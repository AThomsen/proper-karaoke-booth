import { isOperatorEntrypoint } from './operator-entrypoint';
/** Offline CC0 dump evidence only. A Discogs release is not a recording/work assertion. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, type Stats } from 'node:fs';
import { lstat, open, link, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { songCreditKey, validRevision, type CatalogSong } from './enrichment-model';

const GiB = 1024 ** 3;
export type DiscogsBulkFailureCode = 'INVALID_ARGUMENTS' | 'INVALID_PROVENANCE' | 'INVALID_LIMITS' | 'INVALID_CATALOG' |
  'INPUT_IO' | 'INVALID_GZIP' | 'INVALID_XML' | 'RESOURCE_LIMIT' | 'PIN_MISMATCH' | 'OUTPUT_EXISTS' | 'OUTPUT_IO' | 'ABORTED' | 'INTERNAL';
export type DiscogsBulkResource = 'catalog-entries' | 'catalog-bytes' | 'catalog-line' | 'compressed-bytes' | 'xml-bytes' |
  'xml-structure' | 'xml-token' | 'matched-release-ids' | 'output-bytes';
export type DiscogsBulkOutputState = 'not-created' | 'created-unconfirmed' | 'complete';
/** Codes and resources are safe for operator receipts; messages are never printed by the CLI. */
export class DiscogsBulkError extends Error {
  constructor(readonly code: DiscogsBulkFailureCode, message: string, readonly resource?: DiscogsBulkResource) {
    super(message); this.name = 'DiscogsBulkError';
  }
}
const stopped = (signal?: AbortSignal) => { if (signal?.aborted) throw new DiscogsBulkError('ABORTED', 'Discogs extraction was aborted.'); };
const defaults = {
  maxCatalogEntries: 250_000, maxCompressedBytes: 16 * GiB, maxXmlBytes: 256 * GiB,
  maxDepth: 64, maxPendingXmlCharacters: 128 * 1024, maxReleaseCharacters: 2 * 1024 * 1024,
  maxMatchedReleaseIds: 500_000,
  maxSupportPerGroup: 32, maxEvidenceBytes: 64 * 1024 * 1024, maxOutputBytes: 128 * 1024 * 1024,
  progressEveryCompressedBytes: 64 * 1024 * 1024,
} as const;
export type DiscogsBulkLimits = { [K in keyof typeof defaults]: number };
export type DiscogsBulkProvenance = {
  dumpDate: string; sha256: string; sourceUrl: string; catalogRevision: string; compressedBytes?: number;
};
export type DiscogsReleaseContext = {
  releaseId: string; masterId: string | null; releaseTitle: string; released: string | null;
  artistId: string; artistCredit: string; trackTitle: string; trackPosition: string;
  genres: string[]; styles: string[];
};
export type DiscogsBulkCandidate = {
  artist: string; title: string; videoIds: string[]; scope: 'release-context'; decision: 'candidate';
  genres: string[]; styles: string[];
  /** Distinct master groups are not independent editorial sources or recording identity proof. */
  agreement: 'single-context' | 'distinct-master-agreement';
  genreMasterCount: number; styleMasterCount: number; support: DiscogsReleaseContext[];
};
export type DiscogsBulkProgress = {
  compressedBytes: number; xmlBytes: number; observedReleases: number; eligibleReleases: number;
  matchedReleases: number; retainedGroups: number; maxRssKiB: number; verified: boolean;
};
export type DiscogsBulkResult = {
  version: 1; source: 'discogs-bulk'; scope: 'release-context'; decision: 'candidate';
  provenance: DiscogsBulkProvenance & { licence: 'CC0-1.0'; licenceUrl: string; compressedBytes: number; catalogSha256: string };
  counts: { catalogEntries: number; catalogGroups: number; observedReleases: number; eligibleReleases: number;
    matchedReleases: number; candidateGroups: number; ambiguousGroups: number; unknownGroups: number;
    dropped: Record<string, number> };
  candidates: DiscogsBulkCandidate[];
};
type Artist = { id: string; name: string; anv: string; join: string; seen: Set<string> };
type Track = { title: string; position: string; artists: Artist[]; seen: Set<string> };
type Release = { id: string; title: string; released: string; master: string; artists: Artist[];
  track?: Track; tracks: number; genres: string[]; styles: string[]; invalid?: string; start: number; elements: number; seen: Set<string> };
type Group = { artist: string; title: string; videoIds: string[]; contexts: Map<string, DiscogsReleaseContext>;
  bytes: number; ambiguous?: boolean; limited?: boolean; artistId?: string; genres?: string[]; styles?: string[] };
const id = (value: string) => /^[1-9][0-9]{0,19}$/.test(value);
const own = (value: string) => Buffer.from(value).toString('utf8');
const text = (value: string) => own(value.normalize('NFC').replace(/\s+/gu, ' ').trim());
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const labelKey = (values: string[]) => JSON.stringify(values.map(value => text(value).toLowerCase()).sort(compare));
const labels = (values: string[]) => [...new Map(values.map(value => [text(value).toLowerCase(), text(value)])).values()].sort(compare);

function validateProvenance(value: DiscogsBulkProvenance): void {
  if (!value || Object.keys(value).some(key => !['dumpDate', 'sha256', 'sourceUrl', 'catalogRevision', 'compressedBytes'].includes(key)) ||
      !['dumpDate', 'sha256', 'sourceUrl', 'catalogRevision'].every(key => typeof value[key as keyof DiscogsBulkProvenance] === 'string'))
    throw new DiscogsBulkError('INVALID_PROVENANCE', 'Invalid Discogs dump provenance.');
  const date = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(value.dumpDate) && new Date(value.dumpDate + 'T00:00:00.000Z');
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.dumpDate ||
      !/^[a-f0-9]{64}$/.test(value.sha256) || !validRevision.test(value.catalogRevision)) throw new DiscogsBulkError('INVALID_PROVENANCE', 'Invalid Discogs dump provenance.');
  let url: URL;
  try { url = new URL(value.sourceUrl); } catch { throw new DiscogsBulkError('INVALID_PROVENANCE', 'Invalid official Discogs dump URL.'); }
  const key = 'data/' + value.dumpDate.slice(0, 4) + '/discogs_' + value.dumpDate.replaceAll('-', '') + '_releases.xml.gz';
  if (url.protocol !== 'https:' || url.hostname !== 'data.discogs.com' || url.port || url.username || url.password || url.hash ||
      url.pathname !== '/' || [...url.searchParams].length !== 1 || url.searchParams.get('download') !== key)
    throw new DiscogsBulkError('INVALID_PROVENANCE', 'Invalid official Discogs dump URL.');
  if (value.compressedBytes !== undefined && (!Number.isSafeInteger(value.compressedBytes) || value.compressedBytes < 1))
    throw new DiscogsBulkError('INVALID_PROVENANCE', 'Invalid Discogs compressed byte pin.');
}

/** One bounded streaming pass. No evidence is returned before gzip, XML and full compressed SHA verification. */
export async function extractDiscogsBulk(gzip: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, catalog: readonly CatalogSong[],
  provenance: DiscogsBulkProvenance, options: { signal?: AbortSignal; limits?: Partial<DiscogsBulkLimits>;
    onProgress?: (progress: DiscogsBulkProgress) => void } = {}): Promise<DiscogsBulkResult> {
  stopped(options.signal); validateProvenance(provenance);
  const limits: DiscogsBulkLimits = { ...defaults, ...options.limits };
  for (const name of Object.keys(limits) as (keyof DiscogsBulkLimits)[])
    if (!Object.hasOwn(defaults, name) || !Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > defaults[name]) throw new DiscogsBulkError('INVALID_LIMITS', 'Invalid Discogs resource limit.');
  if (!Array.isArray(catalog) || !catalog.length || catalog.length > limits.maxCatalogEntries) throw new DiscogsBulkError('INVALID_CATALOG', 'Invalid public catalog size.', 'catalog-entries');
  const groups = new Map<string, Group>(), videoIds = new Set<string>();
  for (const row of catalog) {
    if (!row || !/^[A-Za-z0-9_-]{11}$/.test(row.videoId) || videoIds.has(row.videoId) ||
        typeof row.artist !== 'string' || typeof row.title !== 'string' || row.artist.length > 500 || row.title.length > 500 ||
        /[\p{Cc}\p{Cs}]/u.test(row.artist + row.title)) throw new DiscogsBulkError('INVALID_CATALOG', 'Invalid or duplicate public catalog identity.');
    videoIds.add(row.videoId);
    const key = songCreditKey(row), group = groups.get(key);
    if (group) group.videoIds.push(row.videoId);
    else groups.set(key, { artist: own(row.artist), title: own(row.title), videoIds: [row.videoId], contexts: new Map(), bytes: 0 });
  }
  const catalogHash = createHash('sha256');
  for (const row of [...catalog].sort((a, b) => compare(a.videoId, b.videoId)))
    catalogHash.update(JSON.stringify([row.videoId, row.artist, row.title]) + '\n');
  const dropped: Record<string, number> = {};
  const seenMatchedReleaseIds = new Map<string, { group: Group; fingerprint: string }>();
  const drop = (reason: string) => { dropped[reason] = (dropped[reason] ?? 0) + 1; };
  let compressedBytes = 0, xmlBytes = 0, observed = 0, eligible = 0, matched = 0, evidenceBytes = 0, retainedGroups = 0;
  const progress = (verified = false) => options.onProgress?.({ compressedBytes, xmlBytes, observedReleases: observed,
    eligibleReleases: eligible, matchedReleases: matched, retainedGroups, maxRssKiB: process.resourceUsage().maxRSS, verified });
  let nextProgress = limits.progressEveryCompressedBytes;
  function discard(group: Group, reason: 'ambiguous' | 'capacity') {
    if (group.contexts.size) retainedGroups--;
    evidenceBytes -= group.bytes; group.bytes = 0; group.contexts.clear(); group.genres = undefined; group.styles = undefined;
    if (reason === 'ambiguous') group.ambiguous = true; else group.limited = true;
    drop(reason);
  }
  function finish(release: Release) {
    if (release.invalid) { drop(release.invalid); return; }
    if (release.artists.length !== 1 || release.tracks !== 1 || !release.track) { drop('not-single-track-single-artist'); return; }
    const primary = release.artists[0], track = release.track;
    const artist = track.artists.length ? track.artists[0] : primary;
    if (!id(primary.id) || !primary.name || primary.join || track.artists.length > 1 || !id(artist.id) || !artist.name || artist.join ||
        artist.id !== primary.id || !release.title || !track.title || primary.id === '194' ||
        /^(?:various(?: artists)?|unknown artist|anonymous)$/i.test(text(primary.name))) { drop('ambiguous-artist'); return; }
    eligible++;
    const credit = artist.anv || artist.name;
    const group = groups.get(songCreditKey({ artist: credit, title: track.title }));
    if (!group) return;
    matched++;
    const genres = labels(release.genres), styles = labels(release.styles);
    const context: DiscogsReleaseContext = { releaseId: release.id, masterId: release.master && release.master !== '0' ? release.master : null,
      releaseTitle: release.title, released: /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(release.released) ? release.released : null,
      artistId: artist.id, artistCredit: credit, trackTitle: track.title, trackPosition: track.position, genres, styles };
    const fingerprint = createHash('sha256').update(JSON.stringify(context)).digest('hex');
    const prior = seenMatchedReleaseIds.get(context.releaseId);
    if (prior) {
      if (prior.group !== group || prior.fingerprint !== fingerprint) {
        discard(group, 'ambiguous'); if (prior.group !== group) discard(prior.group, 'ambiguous');
      }
      else drop('duplicate-release-row');
      return;
    }
    if (seenMatchedReleaseIds.size >= limits.maxMatchedReleaseIds) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs matched release identity index exceeds its bound.', 'matched-release-ids');
    seenMatchedReleaseIds.set(context.releaseId, { group, fingerprint });
    if (group.ambiguous || group.limited) { drop('previously-suppressed-group'); return; }
    if (group.artistId && group.artistId !== artist.id) { discard(group, 'ambiguous'); return; }
    group.artistId = artist.id;
    if (!genres.length && !styles.length) { drop('missing-context-labels'); return; }
    if (group.genres?.length && genres.length && labelKey(group.genres) !== labelKey(genres) ||
        group.styles?.length && styles.length && labelKey(group.styles) !== labelKey(styles)) { discard(group, 'ambiguous'); return; }
    const bytes = Buffer.byteLength(JSON.stringify(context));
    if (group.contexts.size >= limits.maxSupportPerGroup || evidenceBytes + bytes > limits.maxEvidenceBytes) { discard(group, 'capacity'); return; }
    if (!group.contexts.size) retainedGroups++;
    group.artistId = artist.id; group.genres = group.genres?.length ? group.genres : genres; group.styles = group.styles?.length ? group.styles : styles;
    group.contexts.set(context.releaseId, context); group.bytes += bytes; evidenceBytes += bytes;
  }

  const parser = new SaxesParser({ xmlns: false, position: true });
  const stack: string[] = [];
  let release: Release | undefined, activeArtist: Artist | undefined;
  let capture: { path: string; value: string; receive: (value: string) => void; max: number } | undefined;
  let submittedCharacters = 0, eventPosition = 0, pendingCommentEnd = 0, rootSeen = false, closingParser = false;
  let activePart = '', activePartStart = 0;
  const tokenLimit = () => new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs XML token exceeds its bound.', 'xml-token');
  const completedComment = (position: number) => {
    if (pendingCommentEnd && position >= pendingCommentEnd) { eventPosition = pendingCommentEnd; pendingCommentEnd = 0; }
  };
  const event = (position = closingParser ? submittedCharacters : parser.position) => {
    completedComment(position);
    if (!Number.isSafeInteger(position) || position < eventPosition || position > submittedCharacters)
      throw new DiscogsBulkError('INTERNAL', 'Discogs XML event position is invalid.');
    if (position - eventPosition > limits.maxPendingXmlCharacters) throw tokenLimit();
    eventPosition = position;
  };
  const invalid = (reason = 'invalid-release') => { if (release) release.invalid ??= reason; capture = undefined; };
  const boundedRelease = (position = closingParser ? submittedCharacters : parser.position) => {
    if (release && position - release.start > limits.maxReleaseCharacters) invalid('oversized-release');
  };
  const leaf = (path: string, receive: (value: string) => void, max = 500) => { capture = { path, value: '', receive, max }; };
  parser.on('error', () => { throw new DiscogsBulkError('INVALID_XML', 'Invalid Discogs XML.'); });
  parser.on('doctype', () => { throw new DiscogsBulkError('INVALID_XML', 'Discogs XML DTDs are not accepted.'); });
  parser.on('processinginstruction', () => { throw new DiscogsBulkError('INVALID_XML', 'Discogs XML processing instructions are not accepted.'); });
  parser.on('xmldecl', declaration => {
    event(); if (declaration.version !== '1.0' || declaration.encoding && !/^utf-?8$/i.test(declaration.encoding)) throw new DiscogsBulkError('INVALID_XML', 'Discogs XML must be UTF-8 XML 1.0.');
  });
  parser.on('comment', () => {
    // Saxes emits a comment at the second '-' in '-->', before consuming '>'.
    // Charge the entire comment now, but defer its boundary until '>' is read.
    const position = parser.position; completedComment(position);
    if (position + 1 - eventPosition > limits.maxPendingXmlCharacters) throw tokenLimit();
    pendingCommentEnd = position + 1;
  });
  parser.on('opentag', tag => {
    event(); if (capture) invalid();
    stack.push(tag.name);
    if (stack.length > limits.maxDepth || Object.keys(tag.attributes).length > 64) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs XML structure exceeds its bound.', 'xml-structure');
    const path = stack.join('/');
    if (stack.length === 1) { if (tag.name !== 'releases' || rootSeen) throw new DiscogsBulkError('INVALID_XML', 'Invalid Discogs XML root.'); rootSeen = true; }
    if (path === 'releases/release') {
      observed++;
      release = { id: String(tag.attributes.id ?? ''), title: '', released: '', master: '', artists: [], tracks: 0,
        genres: [], styles: [], start: parser.position, elements: 0, seen: new Set() };
      if (!id(release.id) || tag.attributes.status !== undefined && tag.attributes.status !== 'Accepted') invalid();
      return;
    }
    if (!release) { if (stack.length > 1) throw new DiscogsBulkError('INVALID_XML', 'Unexpected Discogs XML root child.'); return; }
    boundedRelease(); if (++release.elements > 20_000) invalid('oversized-release');
    if (release.invalid) return;
    const local = path.slice('releases/release/'.length);
    if (local === 'tracklist/track') { release.tracks++; if (release.tracks > 1) invalid('not-single-track-single-artist'); else release.track = { title: '', position: '', artists: [], seen: new Set() }; }
    if (local.startsWith('tracklist/track/sub_tracks')) invalid('subtracks');
    if (release.invalid) return;
    if (local === 'artists/artist' || local === 'tracklist/track/artists/artist') activeArtist = { id: '', name: '', anv: '', join: '', seen: new Set() };
    const single = (key: 'title' | 'released' | 'master', value: string) => { if (release!.seen.has(key)) invalid(); else { release!.seen.add(key); release![key] = value; } };
    if (local === 'title') leaf(path, value => single('title', value));
    else if (local === 'released') leaf(path, value => single('released', value), 16);
    else if (local === 'master_id') leaf(path, value => { if (value !== '0' && !id(value)) invalid(); else single('master', value); }, 20);
    else if (local === 'genres/genre' || local === 'styles/style') leaf(path, value => {
      const values = local === 'genres/genre' ? release!.genres : release!.styles;
      if (!value || values.length >= 40) invalid('invalid-context-labels'); else values.push(value);
    }, 160);
    else if (local === 'formats/format/descriptions/description') leaf(path, value => {
      if (/^(?:compilation|sampler|mixed|dj mix)$/i.test(value)) invalid('compilation');
    }, 160);
    else if (/^(?:artists\/artist|tracklist\/track\/artists\/artist)\/(?:id|name|anv|join)$/.test(local)) {
      const field = local.slice(local.lastIndexOf('/') + 1) as Exclude<keyof Artist, 'seen'>;
      leaf(path, value => { if (!activeArtist || activeArtist.seen.has(field)) invalid(); else { activeArtist.seen.add(field); activeArtist[field] = value; } }, field === 'id' ? 20 : 500);
    } else if (local === 'tracklist/track/title' || local === 'tracklist/track/position') {
      const field = local.endsWith('/title') ? 'title' : 'position';
      leaf(path, value => { if (release!.track!.seen.has(field)) invalid(); else { release!.track!.seen.add(field); release!.track![field] = value; } });
    } else if (/^(?:extraartists\/artist|tracklist\/track\/extraartists\/artist)\/role$/.test(local)) leaf(path, value => {
      if (value.split(',').some(role => /^(?:featuring|with)(?:$|[\s\[])/i.test(role.trim()))) invalid('ambiguous-artist');
    });
  });
  const characters = (value: string, fromText = false) => {
    const position = closingParser ? submittedCharacters : parser.position;
    // Saxes emits text after consuming the next '<'. That delimiter belongs
    // to the following markup token and must not disappear from its budget.
    const nextMarkup = fromText && activePart[position - activePartStart - 1] === '<';
    event(position - (nextMarkup ? 1 : 0)); boundedRelease(position);
    if (!capture || release?.invalid) return;
    if (capture.value.length + value.length > capture.max) { invalid('oversized-field'); return; }
    capture.value += value;
  };
  parser.on('text', value => characters(value, true)); parser.on('cdata', value => characters(value));
  parser.on('closetag', () => {
    event(); boundedRelease(); const path = stack.join('/');
    if (capture?.path === path) {
      const current = capture; capture = undefined; const value = text(current.value);
      if (/[\p{Cc}\p{Cs}]/u.test(value)) invalid(); else current.receive(value);
    }
    if (release && !release.invalid && (path === 'releases/release/artists/artist' || path === 'releases/release/tracklist/track/artists/artist')) {
      const artists = path === 'releases/release/artists/artist' ? release.artists : release.track!.artists;
      if (!activeArtist || artists.length >= 2) invalid('ambiguous-artist'); else artists.push(activeArtist);
      activeArtist = undefined;
    }
    if (path === 'releases/release' && release) { finish(release); release = undefined; activeArtist = undefined; capture = undefined; }
    stack.pop();
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const feed = (value: string) => {
    const size = Math.max(1, Math.min(64 * 1024, Math.floor(limits.maxPendingXmlCharacters / 2)));
    for (let offset = 0; offset < value.length;) {
      const remaining = limits.maxPendingXmlCharacters - (submittedCharacters - eventPosition);
      if (remaining < 0) throw tokenLimit();
      // At zero, one code unit can close a token (notably '<' after text).
      // If it does not emit a boundary, the immediate post-write check fails.
      const length = Math.min(size, remaining || 1, value.length - offset);
      activePart = value.slice(offset, offset + length); activePartStart = submittedCharacters;
      submittedCharacters += activePart.length;
      parser.write(activePart);
      const commentEnd = pendingCommentEnd - activePartStart - 1;
      if (commentEnd >= 0 && activePart[commentEnd] === '>') completedComment(submittedCharacters);
      if (submittedCharacters - eventPosition > limits.maxPendingXmlCharacters) throw tokenLimit();
      // parser.position after write includes Saxes' retained local index.
      // Submitted UTF-16 length also accounts for a carried CR/high surrogate.
      boundedRelease(submittedCharacters);
      offset += activePart.length; activePart = '';
    }
  };
  const hash = createHash('sha256');
  progress();
  // Preserve ownership of a real Readable so abort destroys a held stdin pipe
  // directly rather than waiting for its async iterator to receive EOF.
  try { await pipeline(gzip instanceof Readable ? gzip : Readable.from(gzip), new Transform({ transform(chunk: Buffer, _encoding, callback) {
    compressedBytes += chunk.length;
    if (compressedBytes > limits.maxCompressedBytes) { callback(new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs compressed input exceeds its bound.', 'compressed-bytes')); return; }
    hash.update(chunk);
    try { if (compressedBytes >= nextProgress) { progress(); nextProgress = compressedBytes + limits.progressEveryCompressedBytes; } callback(null, chunk); }
    catch { callback(new DiscogsBulkError('INTERNAL', 'Discogs progress handler failed.')); }
  } }), createGunzip({ chunkSize: 64 * 1024 }), new Writable({ write(chunk: Buffer, _encoding, callback) {
    try {
      xmlBytes += chunk.length; if (xmlBytes > limits.maxXmlBytes) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs XML input exceeds its bound.', 'xml-bytes');
      feed(decoder.decode(chunk, { stream: true })); callback();
    } catch (error) { callback(error instanceof DiscogsBulkError ? error : new DiscogsBulkError('INVALID_XML', 'Discogs XML must be valid UTF-8.')); }
  } }), { signal: options.signal }); }
  catch (error) {
    try { progress(); } catch { /* Preserve the original typed failure. */ }
    stopped(options.signal);
    if (error instanceof DiscogsBulkError) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'Z_DATA_ERROR' || code === 'Z_BUF_ERROR' || code === 'Z_NEED_DICT')
      throw new DiscogsBulkError('INVALID_GZIP', 'Discogs gzip data or checksum is invalid.');
    throw new DiscogsBulkError('INPUT_IO', 'Discogs compressed input could not be read.');
  }
  stopped(options.signal);
  progress();
  try { feed(decoder.decode()); closingParser = true; parser.close(); closingParser = false; }
  catch (error) { throw error instanceof DiscogsBulkError ? error : new DiscogsBulkError('INVALID_XML', 'Discogs XML must be valid UTF-8.'); }
  if (!rootSeen || release || stack.length) throw new DiscogsBulkError('INVALID_XML', 'Incomplete Discogs XML.');
  if (hash.digest('hex') !== provenance.sha256 || provenance.compressedBytes !== undefined && compressedBytes !== provenance.compressedBytes)
    throw new DiscogsBulkError('PIN_MISMATCH', 'Discogs compressed dump pin mismatch.');
  const candidates: DiscogsBulkCandidate[] = [];
  for (const group of groups.values()) {
    if (!group.contexts.size || group.ambiguous || group.limited) continue;
    const support = [...group.contexts.values()].sort((a, b) => compare(a.releaseId, b.releaseId));
    const genreMasterCount = new Set(support.filter(row => row.genres.length && row.masterId).map(row => row.masterId)).size;
    const styleMasterCount = new Set(support.filter(row => row.styles.length && row.masterId).map(row => row.masterId)).size;
    const genres = group.genres ?? [], styles = group.styles ?? [];
    candidates.push({ artist: group.artist, title: group.title, videoIds: [...group.videoIds].sort(compare), scope: 'release-context', decision: 'candidate',
      genres, styles, genreMasterCount, styleMasterCount,
      agreement: (!genres.length || genreMasterCount >= 2) && (!styles.length || styleMasterCount >= 2) ? 'distinct-master-agreement' : 'single-context', support });
  }
  candidates.sort((a, b) => compare(songCreditKey(a), songCreditKey(b)));
  const ambiguousGroups = [...groups.values()].filter(group => group.ambiguous).length;
  const result: DiscogsBulkResult = { version: 1, source: 'discogs-bulk', scope: 'release-context', decision: 'candidate',
    provenance: { ...provenance, licence: 'CC0-1.0', licenceUrl: 'https://data.discogs.com/', compressedBytes, catalogSha256: catalogHash.digest('hex') },
    counts: { catalogEntries: catalog.length, catalogGroups: groups.size, observedReleases: observed, eligibleReleases: eligible,
      matchedReleases: matched, candidateGroups: candidates.length, ambiguousGroups, unknownGroups: groups.size - candidates.length, dropped }, candidates };
  if (Buffer.byteLength(JSON.stringify(result)) > limits.maxOutputBytes) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs evidence output exceeds its bound.', 'output-bytes');
  stopped(options.signal);
  progress(true);
  return result;
}

async function readCatalog(catalogFile: string, signal: AbortSignal) {
  const catalog: CatalogSong[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true }); let catalogBytes = 0, pending = '';
  const accept = (line: string) => {
    if (!line.trim()) return;
    if (line.length > 4096 || catalog.length >= defaults.maxCatalogEntries)
      throw new DiscogsBulkError('RESOURCE_LIMIT', 'Public catalog input exceeds its bound.', line.length > 4096 ? 'catalog-line' : 'catalog-entries');
    catalog.push(JSON.parse(line) as CatalogSong);
  };
  try {
    for await (const chunk of createReadStream(catalogFile, { signal })) {
      stopped(signal); catalogBytes += chunk.length;
      if (catalogBytes > 128 * 1024 * 1024) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Public catalog input exceeds its bound.', 'catalog-bytes');
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n'); pending = lines.pop()!;
      if (pending.length > 4096) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Public catalog input exceeds its bound.', 'catalog-line');
      for (const line of lines) accept(line);
    }
    accept(pending + decoder.decode());
  } catch (error) {
    stopped(signal); if (error instanceof DiscogsBulkError) throw error;
    throw new DiscogsBulkError(error instanceof SyntaxError || error instanceof TypeError ? 'INVALID_CATALOG' : 'INPUT_IO', 'Public catalog input is unavailable or invalid.');
  }
  return catalog;
}

/** The target appears only after complete verification and a private, fsynced temporary file. */
async function writeEvidence(output: string, bytes: Buffer, signal: AbortSignal, state: (value: DiscogsBulkOutputState) => void) {
  if (bytes.length > defaults.maxOutputBytes) throw new DiscogsBulkError('RESOURCE_LIMIT', 'Discogs evidence output exceeds its bound.', 'output-bytes');
  const requested = resolve(output), parent = await realpath(dirname(requested));
  const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let file: FileHandle | undefined, pending = false;
  const temporaryName = '.discogs-output-' + randomUUID() + '.tmp';
  const scoped = process.platform === 'linux' ? '/proc/self/fd/' + directory.fd : parent;
  const temporary = join(scoped, temporaryName), target = join(scoped, basename(requested));
  let original: Stats;
  const checkDirectory = async () => {
    const current = await directory.stat(), named = await lstat(parent);
    if (!current.isDirectory() || named.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino ||
        named.dev !== original.dev || named.ino !== original.ino || process.platform !== 'win32' &&
        ((current.mode & 0o077) !== 0 || current.uid !== process.getuid!())) throw new DiscogsBulkError('OUTPUT_IO', 'Use an owned private output directory.');
  };
  try {
    original = await directory.stat();
    stopped(signal); await checkDirectory();
    file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); pending = true;
    await file.chmod(0o600);
    for (let at = 0; at < bytes.length;) {
      stopped(signal); const written = await file.write(bytes, at, Math.min(1024 * 1024, bytes.length - at), at);
      if (written.bytesWritten < 1) throw new DiscogsBulkError('OUTPUT_IO', 'Discogs output write stopped.'); at += written.bytesWritten;
    }
    await file.sync(); const descriptor = await file.stat(), named = await lstat(temporary);
    if (!descriptor.isFile() || descriptor.nlink !== 1 || descriptor.size !== bytes.length || descriptor.dev !== named.dev || descriptor.ino !== named.ino ||
        process.platform !== 'win32' && ((descriptor.mode & 0o777) !== 0o600 || descriptor.uid !== process.getuid!()))
      throw new DiscogsBulkError('OUTPUT_IO', 'Discogs output file identity changed.');
    await checkDirectory(); stopped(signal);
    await link(temporary, target); state('created-unconfirmed');
    // After the exclusive commit, finish its durability sequence even if a signal arrives.
    await directory.sync(); await unlink(temporary); pending = false; await directory.sync();
    const completed = await lstat(target), final = await file.stat();
    if (!completed.isFile() || completed.nlink !== 1 || completed.dev !== descriptor.dev || completed.ino !== descriptor.ino ||
        final.size !== bytes.length || completed.size !== bytes.length) throw new DiscogsBulkError('OUTPUT_IO', 'Discogs output file identity changed.');
    await checkDirectory(); state('complete');
  } catch (error) {
    if (error instanceof DiscogsBulkError) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    throw new DiscogsBulkError(code === 'EEXIST' ? 'OUTPUT_EXISTS' : 'OUTPUT_IO', 'Discogs evidence output could not be committed.');
  } finally {
    try { await file?.close(); } finally {
      try { if (pending) await unlink(temporary); } finally { await directory.close(); }
    }
  }
}

async function main() {
  const controller = new AbortController(); let interrupted: 'SIGINT' | 'SIGTERM' | undefined;
  let outputState: DiscogsBulkOutputState = 'not-created', phase: 'input' | 'extract' | 'output' = 'input';
  let snapshot: DiscogsBulkProgress = { compressedBytes: 0, xmlBytes: 0, observedReleases: 0, eligibleReleases: 0,
    matchedReleases: 0, retainedGroups: 0, maxRssKiB: process.resourceUsage().maxRSS, verified: false };
  const signal = (value: 'SIGINT' | 'SIGTERM') => { interrupted ??= value; controller.abort(); };
  const interrupt = () => signal('SIGINT'), terminate = () => signal('SIGTERM');
  const receipt = (value: Record<string, unknown>) => process.stderr.write(JSON.stringify({ version: 1, source: 'discogs-bulk', ...value }) + '\n');
  const brokenReceipt = () => { controller.abort(); process.exitCode = 1; };
  process.stdout.on('error', brokenReceipt); process.stderr.on('error', brokenReceipt);
  process.once('SIGINT', interrupt); process.once('SIGTERM', terminate);
  try {
    const [catalogRevision, catalogFile, gzipFile, dumpDate, sha256, output] = process.argv.slice(2);
    if (!validRevision.test(catalogRevision) || !catalogFile || !gzipFile || !dumpDate || !sha256 || !output || process.argv.length !== 8)
      throw new DiscogsBulkError('INVALID_ARGUMENTS', 'Provide REVISION CATALOG.jsonl RELEASES.xml.gz DUMP_DATE SHA256 OUTPUT.json.');
    const sourceUrl = 'https://data.discogs.com/?download=' + encodeURIComponent('data/' + dumpDate.slice(0, 4) + '/discogs_' + dumpDate.replaceAll('-', '') + '_releases.xml.gz');
    const provenance = { catalogRevision, dumpDate, sha256, sourceUrl }; validateProvenance(provenance);
    receipt({ phase: 'input', input: gzipFile === '-' ? 'stdin' : 'file' });
    const catalog = await readCatalog(catalogFile, controller.signal); phase = 'extract';
    const result = await extractDiscogsBulk(gzipFile === '-' ? process.stdin : createReadStream(gzipFile), catalog, provenance, {
      signal: controller.signal, onProgress: progress => { snapshot = { ...progress }; receipt({ phase: progress.verified ? 'verified' : 'progress', ...progress }); },
    });
    phase = 'output'; stopped(controller.signal); const bytes = Buffer.from(JSON.stringify(result) + '\n');
    await writeEvidence(output, bytes, controller.signal, value => { outputState = value; });
    if (interrupted) throw new DiscogsBulkError('ABORTED', 'Discogs extraction was aborted after committing its verified output.');
    const outputSha256 = createHash('sha256').update(bytes).digest('hex');
    receipt({ phase: 'complete', outputState, outputBytes: bytes.length, outputSha256 });
    process.stdout.write(JSON.stringify({ ...result.counts, compressedBytes: result.provenance.compressedBytes,
      maxRssKiB: process.resourceUsage().maxRSS, outputSha256 }) + '\n');
  } catch (error) {
    const failure = error instanceof DiscogsBulkError ? error : new DiscogsBulkError(phase === 'input' ? 'INPUT_IO' : phase === 'output' ? 'OUTPUT_IO' : 'INTERNAL', 'Discogs operation failed.');
    snapshot.maxRssKiB = process.resourceUsage().maxRSS;
    receipt({ phase: 'failed', code: interrupted && outputState === 'not-created' ? 'ABORTED' : failure.code,
      ...(failure.resource ? { resource: failure.resource } : {}), ...(interrupted ? { signal: interrupted } : {}), outputState, ...snapshot });
    process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
  } finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); }
}
if (isOperatorEntrypoint(import.meta.url, 'discogs-bulk'))
  void main();
