import { isOperatorEntrypoint } from './operator-entrypoint';
/** Offline CC0 dump evidence only. A Discogs release is not a recording/work assertion. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { SaxesParser } from 'saxes';
import { songCreditKey, validRevision, type CatalogSong } from './enrichment-model';

const GiB = 1024 ** 3;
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
    throw new Error('Invalid Discogs dump provenance.');
  const date = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(value.dumpDate) && new Date(value.dumpDate + 'T00:00:00.000Z');
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.dumpDate ||
      !/^[a-f0-9]{64}$/.test(value.sha256) || !validRevision.test(value.catalogRevision)) throw new Error('Invalid Discogs dump provenance.');
  let url: URL;
  try { url = new URL(value.sourceUrl); } catch { throw new Error('Invalid official Discogs dump URL.'); }
  const key = 'data/' + value.dumpDate.slice(0, 4) + '/discogs_' + value.dumpDate.replaceAll('-', '') + '_releases.xml.gz';
  if (url.protocol !== 'https:' || url.hostname !== 'data.discogs.com' || url.port || url.username || url.password || url.hash ||
      url.pathname !== '/' || [...url.searchParams].length !== 1 || url.searchParams.get('download') !== key)
    throw new Error('Invalid official Discogs dump URL.');
  if (value.compressedBytes !== undefined && (!Number.isSafeInteger(value.compressedBytes) || value.compressedBytes < 1))
    throw new Error('Invalid Discogs compressed byte pin.');
}

/** One bounded streaming pass. No evidence is returned before gzip, XML and full compressed SHA verification. */
export async function extractDiscogsBulk(gzip: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, catalog: readonly CatalogSong[],
  provenance: DiscogsBulkProvenance, options: { signal?: AbortSignal; limits?: Partial<DiscogsBulkLimits>;
    onProgress?: (progress: DiscogsBulkProgress) => void } = {}): Promise<DiscogsBulkResult> {
  validateProvenance(provenance);
  const limits: DiscogsBulkLimits = { ...defaults, ...options.limits };
  for (const name of Object.keys(limits) as (keyof DiscogsBulkLimits)[])
    if (!(name in defaults) || !Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > defaults[name]) throw new Error('Invalid Discogs resource limit.');
  if (!Array.isArray(catalog) || !catalog.length || catalog.length > limits.maxCatalogEntries) throw new Error('Invalid public catalog size.');
  const groups = new Map<string, Group>(), videoIds = new Set<string>();
  for (const row of catalog) {
    if (!row || !/^[A-Za-z0-9_-]{11}$/.test(row.videoId) || videoIds.has(row.videoId) ||
        typeof row.artist !== 'string' || typeof row.title !== 'string' || row.artist.length > 500 || row.title.length > 500 ||
        /[\p{Cc}\p{Cs}]/u.test(row.artist + row.title)) throw new Error('Invalid or duplicate public catalog identity.');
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
    if (seenMatchedReleaseIds.size >= limits.maxMatchedReleaseIds) throw new Error('Discogs matched release identity index exceeds its bound.');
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
  let pendingCharacters = 0, rootSeen = false;
  const event = () => { pendingCharacters = 0; };
  const invalid = (reason = 'invalid-release') => { if (release) release.invalid ??= reason; capture = undefined; };
  const boundedRelease = () => {
    if (release && parser.position - release.start > limits.maxReleaseCharacters) invalid('oversized-release');
  };
  const leaf = (path: string, receive: (value: string) => void, max = 500) => { capture = { path, value: '', receive, max }; };
  parser.on('error', () => { throw new Error('Invalid Discogs XML.'); });
  parser.on('doctype', () => { throw new Error('Discogs XML DTDs are not accepted.'); });
  parser.on('processinginstruction', () => { throw new Error('Discogs XML processing instructions are not accepted.'); });
  parser.on('xmldecl', declaration => {
    event(); if (declaration.version !== '1.0' || declaration.encoding && !/^utf-?8$/i.test(declaration.encoding)) throw new Error('Discogs XML must be UTF-8 XML 1.0.');
  });
  parser.on('comment', event);
  parser.on('opentag', tag => {
    event(); if (capture) invalid();
    stack.push(tag.name);
    if (stack.length > limits.maxDepth || Object.keys(tag.attributes).length > 64) throw new Error('Discogs XML structure exceeds its bound.');
    const path = stack.join('/');
    if (stack.length === 1) { if (tag.name !== 'releases' || rootSeen) throw new Error('Invalid Discogs XML root.'); rootSeen = true; }
    if (path === 'releases/release') {
      observed++;
      release = { id: String(tag.attributes.id ?? ''), title: '', released: '', master: '', artists: [], tracks: 0,
        genres: [], styles: [], start: parser.position, elements: 0, seen: new Set() };
      if (!id(release.id) || tag.attributes.status !== undefined && tag.attributes.status !== 'Accepted') invalid();
      return;
    }
    if (!release) { if (stack.length > 1) throw new Error('Unexpected Discogs XML root child.'); return; }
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
  const characters = (value: string) => {
    event(); boundedRelease();
    if (!capture || release?.invalid) return;
    if (capture.value.length + value.length > capture.max) { invalid('oversized-field'); return; }
    capture.value += value;
  };
  parser.on('text', characters); parser.on('cdata', characters);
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
    for (let offset = 0; offset < value.length; offset += size) {
      const part = value.slice(offset, offset + size);
      if (pendingCharacters + part.length > limits.maxPendingXmlCharacters) throw new Error('Discogs XML token exceeds its bound.');
      pendingCharacters += part.length; parser.write(part); boundedRelease();
    }
  };
  const hash = createHash('sha256');
  await pipeline(Readable.from(gzip), new Transform({ transform(chunk: Buffer, _encoding, callback) {
    compressedBytes += chunk.length;
    if (compressedBytes > limits.maxCompressedBytes) { callback(new Error('Discogs compressed input exceeds its bound.')); return; }
    hash.update(chunk);
    try { if (compressedBytes >= nextProgress) { progress(); nextProgress = compressedBytes + limits.progressEveryCompressedBytes; } callback(null, chunk); }
    catch { callback(new Error('Discogs progress handler failed.')); }
  } }), createGunzip({ chunkSize: 64 * 1024 }), new Writable({ write(chunk: Buffer, _encoding, callback) {
    try {
      xmlBytes += chunk.length; if (xmlBytes > limits.maxXmlBytes) throw new Error('Discogs XML input exceeds its bound.');
      feed(decoder.decode(chunk, { stream: true })); callback();
    } catch (error) { callback(error as Error); }
  } }), { signal: options.signal });
  feed(decoder.decode()); parser.close();
  if (!rootSeen || release || stack.length) throw new Error('Incomplete Discogs XML.');
  if (hash.digest('hex') !== provenance.sha256 || provenance.compressedBytes !== undefined && compressedBytes !== provenance.compressedBytes)
    throw new Error('Discogs compressed dump pin mismatch.');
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
  if (Buffer.byteLength(JSON.stringify(result)) > limits.maxOutputBytes) throw new Error('Discogs evidence output exceeds its bound.');
  progress(true);
  return result;
}

async function main() {
  const [catalogRevision, catalogFile, gzipFile, dumpDate, sha256, output] = process.argv.slice(2);
  if (!validRevision.test(catalogRevision) || !catalogFile || !gzipFile || !dumpDate || !sha256 || !output || process.argv.length !== 8)
    throw new Error('Provide REVISION CATALOG.jsonl RELEASES.xml.gz DUMP_DATE SHA256 OUTPUT.json.');
  const catalog: CatalogSong[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true }); let catalogBytes = 0, pending = '';
  const accept = (line: string) => {
    if (!line.trim()) return;
    if (line.length > 4096 || catalog.length >= defaults.maxCatalogEntries) throw new Error('Public catalog input exceeds its bound.');
    catalog.push(JSON.parse(line) as CatalogSong);
  };
  for await (const chunk of createReadStream(catalogFile)) {
    catalogBytes += chunk.length;
    if (catalogBytes > 128 * 1024 * 1024) throw new Error('Public catalog input exceeds its bound.');
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n'); pending = lines.pop()!;
    if (pending.length > 4096) throw new Error('Public catalog input exceeds its bound.');
    for (const line of lines) accept(line);
  }
  accept(pending + decoder.decode());
  const sourceUrl = 'https://data.discogs.com/?download=' + encodeURIComponent('data/' + dumpDate.slice(0, 4) + '/discogs_' + dumpDate.replaceAll('-', '') + '_releases.xml.gz');
  const controller = new AbortController(); const stop = () => controller.abort(); process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const result = await extractDiscogsBulk(createReadStream(gzipFile), catalog, { catalogRevision, dumpDate, sha256, sourceUrl }, {
      signal: controller.signal, onProgress: progress => console.error(JSON.stringify({ source: 'discogs-bulk', ...progress })),
    });
    await writeFile(output, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ...result.counts, compressedBytes: result.provenance.compressedBytes, maxRssKiB: process.resourceUsage().maxRSS,
      outputSha256: createHash('sha256').update(JSON.stringify(result) + '\n').digest('hex') }));
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
if (isOperatorEntrypoint(import.meta.url, 'discogs-bulk'))
  main().catch(() => { console.error('Discogs bulk extraction failed; no verified evidence was published.'); process.exitCode = 1; });
