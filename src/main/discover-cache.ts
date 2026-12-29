import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DISCOVER_MAX_BYTES, parseArtistReferences, parseDiscoverSnapshot, type ArtistReference, type DiscoverSnapshot, type DiscoverPage } from '../domain/discover';

const ONE_MIB = 1024 ** 2;
const MAX_TOTAL = 128 * ONE_MIB;
export const MANIFEST = 'discover-manifest-v1.json';
export const LEGACY = 'discover-v1.json';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Part = { file: string; bytes: number; sha256: string };
const counts = ['songs', 'recordings', 'genres', 'styles', 'moods', 'unclassified'] as const;
type Manifest = {
  version: 1; generatedAt: string; catalogRevision: string; metadataRevision: string;
  parts: Part[]; coverage: Record<typeof counts[number], number>;
};
type ReadFile = (file: string) => Promise<Uint8Array>;
export type DiscoverData = { snapshot: DiscoverSnapshot; artistReferences?: ArtistReference[]; source: DiscoverPage['source']; revision: string };
function check(test: unknown): asserts test { if (!test) throw new Error('Incomplete Discover metadata.'); }
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function discoverFileLimit(file: string) {
  if (file === MANIFEST) return 64 * 1024;
  if (file === LEGACY) return DISCOVER_MAX_BYTES;
  if (/^discover-[0-9a-f]{64}\.json$/.test(file)) return 4 * ONE_MIB;
  throw new Error('Unknown Discover file.');
}
export function readManifest(bytes: Uint8Array) {
  check(bytes.length <= discoverFileLimit(MANIFEST));
  const data = decode(bytes) as Manifest;
  check(data?.version === 1 && hex(data.metadataRevision) &&
    typeof data.catalogRevision === 'string' && /^[1-9]\d{0,18}$/.test(data.catalogRevision) &&
    typeof data.generatedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(data.generatedAt) &&
    Number.isFinite(Date.parse(data.generatedAt)) && Array.isArray(data.parts) && data.parts.length > 0 && data.parts.length <= 64);
  check(counts.every(key => Number.isSafeInteger(data.coverage?.[key]) && data.coverage[key] >= 0 && data.coverage[key] <= 250000));
  let total = 0;
  const names = new Set();
  for (const part of data.parts) {
    check(hex(part?.sha256) && part.file === 'discover-' + part.sha256 + '.json' && !names.has(part.file) &&
      Number.isSafeInteger(part.bytes) && part.bytes > 0 && part.bytes <= discoverFileLimit(part.file));
    names.add(part.file);
    total += part.bytes;
  }
  check(total <= MAX_TOTAL);
  return data;
}

async function assemble(manifest: Manifest, read: ReadFile) {
  const artistReferences: ArtistReference[] = [];
  const snapshot: DiscoverSnapshot = { version: 1, catalogRevision: manifest.catalogRevision, songs: [] };
  const videos = new Set<string>(), ids = new Set<string>();
  const actual = { songs: 0, recordings: 0, genres: 0, styles: 0, moods: 0, unclassified: 0 };
  for (const part of manifest.parts) {
    const data = await read(part.file);
    check(data.byteLength === part.bytes && digest(data) === part.sha256);
    const raw = decode(data);
    const section = parseDiscoverSnapshot(raw);
    const references = parseArtistReferences(raw?.artistReferences);
    check(references && artistReferences.length + references.length <= 100000);
    for (const row of references) artistReferences.push(row);
    check(section && section.catalogRevision === manifest.catalogRevision);
    for (const song of section.songs) {
      check(!ids.has(song.id) && ++actual.songs <= manifest.coverage.songs);
      ids.add(song.id);
      for (const recording of song.recordings) {
        check(!videos.has(recording.youtubeId) && ++actual.recordings <= manifest.coverage.recordings);
        videos.add(recording.youtubeId);
      }
      if (song.genres.length) actual.genres++;
      if (song.styles.length) actual.styles++;
      if (song.moods.length) actual.moods++;
      if (!song.genres.length && !song.styles.length && !song.moods.length) actual.unclassified++;
      snapshot.songs.push(song);
    }
  }
  check(actual.songs && counts.every(key => manifest.coverage[key] === actual[key]));
  return { snapshot, artistReferences };
}

/** Worker-only. Atomic replacement after verifying the entire publication. The
 * previous complete edition stays readable during a failed/interrupted update. */
export class DiscoverCache {
  private readonly db: DatabaseSync;
  private current?: DiscoverData;
  private checkedAt = 0;
  private manifestHash = '';
  constructor(file: string, private readonly read: ReadFile) {
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS edition(file TEXT PRIMARY KEY, data BLOB NOT NULL)');
  }
  close() { this.db.close(); }
  private part(file: string) {
    const row = this.db.prepare('SELECT data FROM edition WHERE file=? AND length(data) <= ?').get(file, discoverFileLimit(file));
    return row?.data instanceof Uint8Array ? row.data : null;
  }
  private commit(files: Map<string, Uint8Array>) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM edition');
      const add = this.db.prepare('INSERT INTO edition VALUES(?,?)');
      for (const [file, bytes] of files) add.run(file, bytes);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async sync(force = false, online = true): Promise<DiscoverData> {
    if (this.current && (!online || (!force && Date.now() - this.checkedAt < (this.current.source === 'current' ? 6 * 3600000 : 60000))))
      return this.current;
    const cached = this.part(MANIFEST);
    if (online) {
      this.checkedAt = Date.now();
      try {
        const bytes = await this.read(MANIFEST);
        const manifest = readManifest(bytes);
        const hash = digest(bytes);
        if (this.current && hash === this.manifestHash) return this.current = { ...this.current, source: 'current' };
        const files = new Map([[MANIFEST, bytes]]);
        const edition = await assemble(manifest, async file => {
          const stored = this.part(file);
          const data = stored && file === 'discover-' + digest(stored) + '.json' ? stored : await this.read(file);
          files.set(file, data);
          return data;
        });
        this.commit(files);
        this.manifestHash = hash;
        return this.current = { ...edition, source: 'current', revision: manifest.metadataRevision };
      } catch { /* Fall through to an independently verified edition. */ }
    }
    if (this.current && this.manifestHash) return this.current = { ...this.current, source: 'cached' };
    if (cached) try {
      const manifest = readManifest(cached);
      const edition = await assemble(manifest, async file => { const part = this.part(file); check(part); return part; });
      this.manifestHash = digest(cached);
      return this.current = { ...edition, source: 'cached', revision: manifest.metadataRevision };
    } catch { /* Ignore incomplete or corrupt local copies. */ }
    if (online) try {
      const bytes = await this.read(LEGACY);
      check(bytes.byteLength <= DISCOVER_MAX_BYTES);
      const snapshot = parseDiscoverSnapshot(decode(bytes));
      if (snapshot) return this.current = { snapshot, source: 'legacy', revision: digest(bytes) };
    } catch { /* A library without a network connection can still be browsed. */ }
    return this.current ??= { snapshot: { version: 1, catalogRevision: '0', songs: [] }, source: 'offline', revision: '' };
  }
}
