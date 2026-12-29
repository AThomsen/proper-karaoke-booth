import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAcousticBrainzClient, type AcousticQueryClient } from './acousticbrainz-catalog';
import type { CurrentPublicCatalog } from './discover-build';
import { refreshDiscover, type DiscoverRefreshConfig } from './discover-refresh';
import { validateDiscoverBundle } from './discover-publish';
import type { CatalogVersion } from './discover-projection';
import { parseDiscoverSnapshot } from '../../src/domain/discover';
import { createWikidataQueryClient, type WikidataBinding, type WikidataQueryClient } from './wikidata-catalog';

const linux = { skip: process.platform !== 'linux', timeout: 120_000 };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const video = (number: number) => number.toString(36).padStart(11, '0');
const mbid = (number: number) => '00000000-0000-4000-8000-' + number.toString(16).padStart(12, '0');
const row = (number: number, artist = 'Fictional Artist ' + String(number).padStart(4, '0')): CatalogVersion =>
  ({ youtubeId: video(number), artist, title: 'Fictional Song' });
const catalog = (records: CatalogVersion[], catalogRevision: string): CurrentPublicCatalog => ({ version: 1,
  source: 'karaoke-nerds-public-projection', catalogRevision, records,
  sourceDataSha256: hash(JSON.stringify({ catalogRevision, records })) });
const reviewed = { revision: '1', catalog: [], bindings: [], facts: [], popularity: [] };
function clock() {
  // The real runner's TTL check sees past, fresh source observations; pacing itself advances without wall-clock sleeps.
  let value = Date.now() - 3_600_000;
  return { now: () => value, date: () => new Date(value), sleep: async (ms: number) => { value += ms; }, advance: (ms: number) => { value += ms; } };
}
async function fixture(t: TestContext) {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected external request in the isolated service fixture.'); });
  const root = await mkdtemp(join(tmpdir(), 'discover-service-stability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config: DiscoverRefreshConfig = { version: 1, mode: 'publish', stateDirectory: join(root, 'state'),
    publicDirectory: join(root, 'public'), reviewedInputFile: join(root, 'reviewed.json') };
  await mkdir(config.stateDirectory, { mode: 0o700 }); await mkdir(config.publicDirectory, { mode: 0o755 });
  const legacy = Buffer.from(JSON.stringify({ version: 1, catalogRevision: '1', songs: [] }) + '\n');
  await writeFile(join(config.publicDirectory, 'discover-v1.json'), legacy, { mode: 0o644 });
  return { root, config, legacy };
}
const term = (value: string) => ({ type: 'literal' as const, value });
const uri = (qid: string) => ({ type: 'uri' as const, value: 'http://www.wikidata.org/entity/' + qid });
function sparql(rows: WikidataBinding[]) {
  return new Response(JSON.stringify({ head: { vars: [...new Set(rows.flatMap(row => Object.keys(row)))] }, results: { bindings: rows } }),
    { headers: { 'content-type': 'application/sparql-results+json' } });
}
function wikidataProvider(config: DiscoverRefreshConfig, time: ReturnType<typeof clock>, tagged: boolean) {
  const calls = { artists: [] as string[][], genres: 0, artistObservations: 0, rememberArtists: 0, lookup: 0 };
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input)); assert.equal(url.origin + url.pathname, 'https://query.wikidata.org/sparql');
    const query = url.searchParams.get('query')!;
    if (query.includes('SELECT DISTINCT ?genre ?node')) {
      calls.genres++;
      const ids = [...new Set([...query.matchAll(/wd:(Q[1-9][0-9]*)\b/g)].map(match => match[1]))];
      return sparql(ids.map(id => ({ genre: uri(id), node: uri(id), nodeLabel: term('rock music') })));
    }
    const names = [...query.matchAll(/("(?:[^"\\]|\\.)*")@en/g)].map(match => JSON.parse(match[1]) as string);
    assert.ok(names.length > 0 && names.length <= 25); calls.artists.push(names);
    return sparql(tagged ? names.map(name => ({ requested: term(name), artist: uri('Q1'), artistLabel: term(name),
      mbid: term(mbid(1)), genre: uri('Q10'), genreLabel: term('rock music') })) : []);
  };
  const real = createWikidataQueryClient({ cacheDirectory: join(config.stateDirectory, 'wikidata-cache'), fetch: fetcher, ...time });
  // Counts these methods only when the service and real runner preserve the stable-provider capability surface.
  const client: WikidataQueryClient = { query: query => real.query(query), lookup: query => { calls.lookup++; return real.lookup!(query); },
    artistObservations: names => { calls.artistObservations++; return real.artistObservations!(names); },
    rememberArtists: (names, value) => { calls.rememberArtists++; return real.rememberArtists!(names, value); } };
  return { client, calls };
}
async function cacheBytes(directory: string) {
  return new Map(await Promise.all((await readdir(directory)).sort().map(async name => [name, hash(await readFile(join(directory, name)))] as const)));
}
async function published(config: DiscoverRefreshConfig) {
  const bundle = await validateDiscoverBundle(config.publicDirectory, { allowUnreferencedFiles: true });
  for (const part of bundle.publication.parts) assert.ok(parseDiscoverSnapshot(JSON.parse(part.data.toString('utf8'))));
  const songs = bundle.publication.parts.flatMap(part => part.snapshot.songs);
  return { bundle, byVideo: new Map(songs.flatMap(song => song.recordings.map(recording => [recording.youtubeId, song] as const))) };
}
async function assertClean(f: Awaited<ReturnType<typeof fixture>>) {
  assert.deepEqual(await readdir(join(f.config.stateDirectory, 'work')), []);
  assert.deepEqual(await readFile(join(f.config.publicDirectory, 'discover-v1.json')), f.legacy);
  for (const name of ['refresh-pending.json', 'staged-hold.json']) await assert.rejects(readFile(join(f.config.stateDirectory, name)), { code: 'ENOENT' });
}

test('real service preserves 1,500 stable artist observations across insertion/reorder and catches up all 1,502', linux, async t => {
  const f = await fixture(t), time = clock(), provider = wikidataProvider(f.config, time, true);
  const original = Array.from({ length: 1501 }, (_, index) => row(index + 1));
  let current = catalog(original, '37');
  const dependencies = { catalog: async () => current, reviewed, wikidataClient: provider.client, now: time.date };
  const first = await refreshDiscover(f.config, dependencies);
  assert.equal(first.outcome, 'published'); assert.equal(first.coverage.recordings, 1501); assert.equal(first.coverage.genres, 1500);
  assert.equal(provider.calls.artists.length, 60); assert.equal(provider.calls.artistObservations, 1); assert.equal(provider.calls.rememberArtists, 60);
  assert.ok(provider.calls.lookup > 0, 'the service must preserve validated cache-only lookup after the default network cap');
  const before = await published(f.config), stable = await cacheBytes(join(f.config.stateDirectory, 'wikidata-cache', 'artists-v1'));
  assert.equal(stable.size, 1500);
  const oldTagged = new Map([...before.byVideo].filter(([, song]) => song.genres.length)); assert.equal(oldTagged.size, 1500);
  time.advance(300_000);
  const added = row(9999, 'A New Initial Fictional Artist'); current = catalog([added, ...original].reverse(), '38');
  const second = await refreshDiscover(f.config, dependencies);
  assert.equal(second.outcome, 'published'); assert.equal(second.coverage.recordings, 1502); assert.equal(second.coverage.genres, 1502);
  assert.equal(provider.calls.artists.length, 61); assert.deepEqual(provider.calls.artists[60], [added.artist, original[1500].artist]);
  assert.equal(provider.calls.artistObservations, 2); assert.equal(provider.calls.rememberArtists, 61);
  const after = await published(f.config), nowStable = await cacheBytes(join(f.config.stateDirectory, 'wikidata-cache', 'artists-v1'));
  assert.equal(after.byVideo.size, 1502); assert.equal(nowStable.size, 1502);
  for (const [id, song] of oldTagged) {
    assert.deepEqual(after.byVideo.get(id)?.genres, song.genres);
    assert.deepEqual(after.byVideo.get(id)?.metadataEvidence, song.metadataEvidence);
  }
  for (const [file, bytes] of stable) assert.equal(nowStable.get(file), bytes, 'source proof bytes and observation age must not renew on read');
  await assertClean(f);
});

test('real service and Acoustic runner retain 720 stable moods and catch up both missing/new records under default60', linux, async t => {
  const f = await fixture(t), time = clock(), wd = wikidataProvider(f.config, time, false);
  const original = Array.from({ length: 721 }, (_, index) => row(index + 1));
  const added = row(9999, 'A New Initial Fictional Artist');
  const sourceRecords = [...original.map((recording, index) => ({ id: mbid(index + 1), artist: recording.artist, title: recording.title })),
    { id: mbid(9999), artist: added.artist, title: added.title }];
  const mbBytes = Buffer.from(JSON.stringify({ version: 1, revision: '16', source: 'musicbrainz', dataset: 'synthetic-service-cache',
    observedAt: time.date().toISOString(), records: sourceRecords }) + '\n');
  f.config.musicBrainzFile = join(f.root, 'public-musicbrainz.json'); f.config.musicBrainzSha256 = hash(mbBytes);
  await writeFile(f.config.musicBrainzFile, mbBytes, { mode: 0o600 });
  const calls: string[][] = [];
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input)); assert.equal(url.origin + url.pathname, 'https://acousticbrainz.org/api/v1/high-level');
    const ids = url.searchParams.get('recording_ids')!.split(';'); assert.ok(ids.length > 0 && ids.length <= 12); calls.push(ids);
    return new Response(JSON.stringify(Object.fromEntries(ids.map(id => [id, { '0': { highlevel: {
      mood_happy: { value: 'happy', probability: .8 }, mood_sad: { value: 'not_sad', probability: .99 },
    } } }]))), { headers: { 'content-type': 'application/json' } });
  };
  const acousticClient: AcousticQueryClient = createAcousticBrainzClient({ cacheDirectory: join(f.config.stateDirectory, 'acousticbrainz-cache'), fetch: fetcher, ...time });
  let current = catalog(original, '37');
  const dependencies = { catalog: async () => current, reviewed, wikidataClient: wd.client, acousticClient, now: time.date };
  const first = await refreshDiscover(f.config, dependencies);
  assert.equal(first.outcome, 'published'); assert.equal(first.coverage.recordings, 721); assert.equal(first.coverage.moods, 720); assert.equal(calls.length, 60);
  const before = await published(f.config), stable = await cacheBytes(join(f.config.stateDirectory, 'acousticbrainz-cache', 'recordings-v1'));
  assert.equal(stable.size, 720);
  const oldTagged = new Map([...before.byVideo].filter(([, song]) => song.moods.length)); assert.equal(oldTagged.size, 720);
  time.advance(300_000); current = catalog([added, ...original].reverse(), '38');
  const second = await refreshDiscover(f.config, dependencies);
  assert.equal(second.outcome, 'published'); assert.equal(second.coverage.recordings, 722); assert.equal(second.coverage.moods, 722);
  assert.equal(calls.length, 61); assert.deepEqual(calls[60], [mbid(721), mbid(9999)]);
  const after = await published(f.config), nowStable = await cacheBytes(join(f.config.stateDirectory, 'acousticbrainz-cache', 'recordings-v1'));
  assert.equal(after.byVideo.size, 722); assert.equal(nowStable.size, 722);
  for (const [id, song] of oldTagged) {
    assert.deepEqual(after.byVideo.get(id)?.moods, song.moods);
    assert.deepEqual(after.byVideo.get(id)?.metadataEvidence?.moods, song.metadataEvidence?.moods);
    assert.equal(after.byVideo.get(id)?.metadataEvidence?.moods?.basis, 'model-estimate');
  }
  for (const [file, bytes] of stable) assert.equal(nowStable.get(file), bytes, 'reading retained mood evidence must not renew its source proof');
  await assertClean(f);
});
