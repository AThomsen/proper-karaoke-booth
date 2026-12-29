import { createHash } from 'node:crypto';
import { DISCOVER_MAX_BYTES, parseDiscoverSnapshot } from '../../src/domain/discover';
import { canonicalDiscoverArtistReference, canonicalDiscoverEvidence, discoverCreditKey, validDiscoverEvidence,
  type DiscoverArtistReference, type ExportDiscoverSnapshot, type ExportDiscoverSong } from './discover-projection';

export const DISCOVER_PART_MAX_BYTES = 4 * 1024 * 1024;
export const DISCOVER_PUBLICATION_MAX_BYTES = 128 * 1024 * 1024;
export const DISCOVER_PUBLICATION_MAX_PARTS = 64;
export const DISCOVER_PUBLICATION_MAX_RECORDS = 250000;
export const DISCOVER_MAX_ARTIST_REFERENCES = 100000;
export type DiscoverCoverage = { songs: number; recordings: number; genres: number; styles: number; moods: number; unclassified: number };
export type DiscoverPartReference = { file: string; sha256: string; bytes: number };
export type DiscoverManifest = {
  version: 1; metadataRevision: string; catalogRevision: string; generatedAt: string;
  parts: DiscoverPartReference[]; coverage: DiscoverCoverage;
};
export type DiscoverPart = DiscoverPartReference & { data: Buffer; snapshot: ExportDiscoverSnapshot };
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');

/** Counts classified display groups, not inferred works, distinct terms, or recording versions. */
export function discoverCoverage(songs: readonly ExportDiscoverSong[]): DiscoverCoverage {
  return { songs: songs.length, recordings: songs.reduce((count, song) => count + song.recordings.length, 0),
    genres: songs.filter(song => song.genres.length).length, styles: songs.filter(song => song.styles.length).length,
    moods: songs.filter(song => song.moods.length).length,
    unclassified: songs.filter(song => !song.genres.length && !song.styles.length && !song.moods.length).length };
}

function legacy(snapshot: ExportDiscoverSnapshot | undefined) {
  if (!snapshot || !parseDiscoverSnapshot(snapshot)) return undefined;
  const clean = { version: 1 as const, catalogRevision: snapshot.catalogRevision, songs: snapshot.songs.map(song => canonicalSong(song, snapshot.catalogRevision)) };
  const data = bytes(clean);
  return data.length <= DISCOVER_MAX_BYTES ? { snapshot: clean, data } : undefined;
}

function canonicalSong(song: ExportDiscoverSong, revision: string): ExportDiscoverSong {
  const parsed = parseDiscoverSnapshot({ version: 1, catalogRevision: revision, songs: [song] });
  if (!parsed || song.metadataEvidence !== undefined && (!validDiscoverEvidence(song.metadataEvidence) ||
      Object.keys(song.metadataEvidence).some(field => !song[field as 'genres' | 'styles' | 'moods'].length)))
    throw new Error('Invalid Discover publication song.');
  // 1.3 ignores this field; 1.4 parses it before popularity. Pin its serialized position independently of either parser.
  const { metadataEvidence: _parsedEvidence, ...publicSong } = parsed.songs[0] as ExportDiscoverSong;
  return { ...publicSong, recordings: [...publicSong.recordings].sort((a, b) => a.youtubeId < b.youtubeId ? -1 : a.youtubeId > b.youtubeId ? 1 : 0),
    ...(song.metadataEvidence ? { metadataEvidence: canonicalDiscoverEvidence(song.metadataEvidence) } : {}) };
}

/** Pure content-addressed export. Callers own new-file writes and atomic publication. */
export function createDiscoverPublication(full: ExportDiscoverSnapshot, reviewed: ExportDiscoverSnapshot | undefined, generatedAt: string) {
  if (typeof generatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(generatedAt) ||
      !Number.isFinite(Date.parse(generatedAt)) || new Date(generatedAt).toISOString() !== generatedAt ||
      full.version !== 1 || !/^[1-9]\d{0,18}$/.test(full.catalogRevision) || reviewed && reviewed.catalogRevision !== full.catalogRevision)
    throw new Error('Invalid Discover publication header.');
  const coverage = discoverCoverage(full.songs);
  if (coverage.songs < 1 || coverage.recordings < 1) throw new Error('A complete Discover publication must contain songs and recordings.');
  if (coverage.songs > DISCOVER_PUBLICATION_MAX_RECORDS || coverage.recordings > DISCOVER_PUBLICATION_MAX_RECORDS)
    throw new Error('Discover publication exceeds the aggregate recording limit.');
  const songs = full.songs.map(song => canonicalSong(song, full.catalogRevision)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (full.artistReferences && full.artistReferences.length > DISCOVER_MAX_ARTIST_REFERENCES)
    throw new Error('Discover publication exceeds the artist-reference limit.');
  const artists = new Set<string>();
  const artistReferences = (full.artistReferences ?? []).map(canonicalDiscoverArtistReference).sort((a, b) => {
    const first = discoverCreditKey({ title: '', artist: a.artist }), second = discoverCreditKey({ title: '', artist: b.artist });
    return first < second ? -1 : first > second ? 1 : 0;
  });
  for (const reference of artistReferences) {
    const key = discoverCreditKey({ title: '', artist: reference.artist });
    if (artists.has(key)) throw new Error('Discover publication contains a duplicate artist reference.');
    artists.add(key);
  }
  const ids = new Set<string>();
  const videos = new Set<string>();
  const parts: DiscoverPart[] = [];
  const prefix = Buffer.byteLength(JSON.stringify({ version: 1, catalogRevision: full.catalogRevision, songs: [] }) + '\n');
  let pending: ExportDiscoverSong[] = [];
  let length = prefix;
  let totalBytes = 0;
  const emit = (snapshot: ExportDiscoverSnapshot) => {
    if (!parseDiscoverSnapshot(snapshot)) throw new Error('Discover part is invalid.');
    const data = bytes(snapshot);
    if (data.length > DISCOVER_PART_MAX_BYTES) throw new Error('Discover part exceeds the supported byte limit.');
    totalBytes += data.length;
    if (totalBytes > DISCOVER_PUBLICATION_MAX_BYTES || parts.length >= DISCOVER_PUBLICATION_MAX_PARTS)
      throw new Error('Discover publication exceeds the aggregate part or byte limit.');
    const sha256 = digest(data);
    parts.push({ file: 'discover-' + sha256 + '.json', sha256, bytes: data.length, data, snapshot });
  };
  const finish = () => {
    emit({ version: 1, catalogRevision: full.catalogRevision, songs: pending });
    pending = [];
    length = prefix;
  };
  for (const song of songs) {
    if (ids.has(song.id) ||
        song.recordings.some(recording => videos.has(recording.youtubeId))) throw new Error('Invalid or duplicate Discover publication recording.');
    ids.add(song.id);
    for (const recording of song.recordings) videos.add(recording.youtubeId);
    const size = Buffer.byteLength(JSON.stringify(song));
    if (size + prefix > DISCOVER_PART_MAX_BYTES) throw new Error('One Discover song exceeds the part byte limit.');
    if (pending.length && (length + 1 + size > DISCOVER_PART_MAX_BYTES || pending.length >= 50000)) finish();
    length += size + (pending.length ? 1 : 0);
    pending.push(song);
  }
  if (pending.length || !parts.length && !artistReferences.length) finish();
  const referencePrefix = Buffer.byteLength(JSON.stringify({ version: 1, catalogRevision: full.catalogRevision, songs: [], artistReferences: [] }) + '\n');
  let pendingReferences: DiscoverArtistReference[] = [];
  let referenceLength = referencePrefix;
  const finishReferences = () => {
    emit({ version: 1, catalogRevision: full.catalogRevision, songs: [], artistReferences: pendingReferences });
    pendingReferences = [];
    referenceLength = referencePrefix;
  };
  for (const reference of artistReferences) {
    const size = Buffer.byteLength(JSON.stringify(reference));
    if (size + referencePrefix > DISCOVER_PART_MAX_BYTES) throw new Error('One Discover artist reference exceeds the part byte limit.');
    if (pendingReferences.length && referenceLength + 1 + size > DISCOVER_PART_MAX_BYTES) finishReferences();
    referenceLength += size + (pendingReferences.length ? 1 : 0);
    pendingReferences.push(reference);
  }
  if (pendingReferences.length) finishReferences();
  const references = parts.map(({ file, sha256, bytes }) => ({ file, sha256, bytes }));
  const content = { version: 1 as const, catalogRevision: full.catalogRevision, parts: references, coverage };
  const manifest: DiscoverManifest = { version: 1, metadataRevision: digest(JSON.stringify(content)),
    catalogRevision: full.catalogRevision, generatedAt, parts: references, coverage };
  const fullLegacy = legacy({ version: 1, catalogRevision: full.catalogRevision, songs });
  const reviewedLegacy = fullLegacy ? undefined : legacy(reviewed);
  return { manifest, parts, legacy: fullLegacy ? { ...fullLegacy, source: 'full' as const } :
    reviewedLegacy ? { ...reviewedLegacy, source: 'reviewed' as const } : undefined };
}
