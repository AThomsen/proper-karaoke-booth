import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { songCreditKey, type Manifest } from './enrichment-model';
import { validDiscoverEvidence } from './discover-projection';
import { AcousticBrainzError, AcousticBrainzCacheMiss, ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT, createAcousticBrainzClient, normalizeAcousticHigh,
  runPublicAcousticBrainzCatalog, selectPublicAcousticRecordings, type AcousticProgress } from './acousticbrainz-catalog';

const id = 'e1c1e70d-ba66-4f08-a26b-05fb748758b1', id2 = 'e1c1e70d-ba66-4f08-a26b-05fb748758b2';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const source = (records: Manifest['records'] = [{ id, artist: 'Example Artist', title: 'Example Song', releaseYear: 1999 }]): Manifest =>
  ({ version: 1, revision: '16', source: 'musicbrainz', dataset: '20261205-002220', observedAt: '2026-12-05T00:22:20.000Z', records });
const high = () => ({ [id]: { '0': { metadata: { discarded: true }, highlevel: {
  mood_happy: { value: 'happy', probability: .8, all: { ignored: 1 } }, mood_sad: { value: 'not_sad', probability: .99 },
  mood_relaxed: { value: 'relaxed', probability: .64 }, genre_rosamerica: { value: 'rock', probability: .99 }
} } } });
const response = (value: unknown = high()) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
async function directory(t: { after: (fn: () => Promise<unknown>) => void }) {
  const value = await mkdtemp(join(tmpdir(), 'acoustic-catalog-fixture-')); t.after(() => rm(value, { recursive: true, force: true })); return value;
}
function clock() { let now = Date.parse('2026-12-29T00:00:00.000Z'); return { now: () => now, sleep: async (ms: number) => { now += ms; }, advance: (ms: number) => { now += ms; } }; }
async function runFixture(t: { after: (fn: () => Promise<unknown>) => void }, sourceRecords?: Manifest['records']) {
  const dir = await directory(t), musicBrainzFile = join(dir, 'musicbrainz.json'), inputFile = join(dir, 'catalog.json');
  const bytes = Buffer.from(JSON.stringify(source(sourceRecords))); await writeFile(musicBrainzFile, bytes);
  const records = sourceRecords ? sourceRecords.map((record, index) => ({ youtubeId: 'public-' + index, artist: record.artist, title: record.title })) :
    [{ youtubeId: 'public-id', artist: ' Example Artist ', title: 'Example\tSong' }], catalogRevision = '37';
  await writeFile(inputFile, JSON.stringify({ version: 1, source: 'karaoke-nerds-public-projection', catalogRevision,
    sourceDataSha256: hash(JSON.stringify({ catalogRevision, records })), records }));
  return { musicBrainzFile, musicBrainzSha256: hash(bytes), inputFile, cacheDirectory: join(dir, 'cache'), outputFile: join(dir, 'output.json') };
}
const record = (n: number, artist = 'Artist ' + String(n).padStart(4, '0')) => ({
  id: '00000000-0000-0000-0000-' + n.toString(16).padStart(12, '0'), artist, title: 'Song'
});
async function replaceFixture(paths: Awaited<ReturnType<typeof runFixture>>, records: Manifest['records']) {
  const bytes = Buffer.from(JSON.stringify(source(records))); await writeFile(paths.musicBrainzFile, bytes);
  const catalogRecords = records.map((row, index) => ({ youtubeId: 'public-' + index, artist: row.artist, title: row.title })), catalogRevision = '38';
  await writeFile(paths.inputFile, JSON.stringify({ version: 1, source: 'karaoke-nerds-public-projection', catalogRevision,
    sourceDataSha256: hash(JSON.stringify({ catalogRevision, records: catalogRecords })), records: catalogRecords }));
  return { ...paths, musicBrainzSha256: hash(bytes) };
}
function happyFetcher(calls: string[][]): typeof fetch {
  return async input => { const ids = new URL(String(input)).searchParams.get('recording_ids')!.split(';'); calls.push(ids);
    return response(Object.fromEntries(ids.map(id => [id, { 0: { highlevel: { mood_happy: { value: 'happy', probability: .8 } } } }]))); };
}

test('high-level projection retains source mood fields only and accepts explicit empty responses', () => {
  const clean = normalizeAcousticHigh(high(), [id]);
  assert.equal(clean[id]['0']?.highlevel.mood_happy.probability, .8);
  assert.ok(!JSON.stringify(clean).includes('metadata')); assert.ok(!JSON.stringify(clean).includes('rock'));
  assert.deepEqual(normalizeAcousticHigh({}, [id]), {});
  assert.deepEqual(normalizeAcousticHigh({ [id]: {} }, [id]), { [id]: {} });
  assert.throws(() => normalizeAcousticHigh({ [id2]: {} }, [id]), AcousticBrainzError);
  assert.throws(() => normalizeAcousticHigh({ [id]: { 0: { highlevel: { mood_happy: { value: 'happy', probability: 2 } } } } }, [id]), AcousticBrainzError);
});

test('documented mbid_mapping accepts only empty or requested identity mappings and is discarded', () => {
  const expected = normalizeAcousticHigh(high(), [id]);
  assert.deepEqual(normalizeAcousticHigh({ ...high(), mbid_mapping: {} }, [id]), expected);
  assert.deepEqual(normalizeAcousticHigh({ ...high(), mbid_mapping: { [id]: id } }, [id]), expected);
  assert.deepEqual(normalizeAcousticHigh({ mbid_mapping: {} }, [id]), {});
  for (const mapping of [[], { [id]: id2 }, { [id2]: id2 }, { [id.toUpperCase()]: id }])
    assert.throws(() => normalizeAcousticHigh({ ...high(), mbid_mapping: mapping }, [id]), error =>
      error instanceof AcousticBrainzError && error.reason === 'schema' && error.detail === 'mbid-mapping');
  assert.throws(() => normalizeAcousticHigh({ ...high(), mbid_mapping: {}, [id2]: {} }, [id]), AcousticBrainzError);
});

test('exact normalized public credit matching rejects multiple recordings and unmatched credits', () => {
  const result = selectPublicAcousticRecordings([{ artist: 'example artist', title: 'EXAMPLE SONG' },
    { artist: 'Other', title: 'Song' }, { artist: 'Unknown', title: 'Song' }], source([
    { id, artist: 'Example Artist', title: 'Example Song' }, { id: id2, artist: 'Other', title: 'Song' },
    { id: 'e1c1e70d-ba66-4f08-a26b-05fb748758b3', artist: 'Other', title: 'Song' }
  ]));
  assert.equal(result.records.length, 1); assert.equal(result.records[0].id, id);
  assert.equal(result.counts.ambiguousCredits, 1); assert.equal(result.counts.unmatchedCredits, 1);
  assert.throws(() => selectPublicAcousticRecordings([], { ...source(), source: 'wikidata' }), /MusicBrainz/);
});

test('fixed official high-level endpoint uses credentials omit, no redirects, and validated query cache', async t => {
  const cacheDirectory = await directory(t); let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++; const url = new URL(String(input)); assert.equal(url.origin + url.pathname, ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT);
    assert.equal(url.searchParams.get('recording_ids'), id); assert.equal(init?.credentials, 'omit'); assert.equal(init?.redirect, 'error');
    assert.match((init?.headers as Record<string, string>)['User-Agent'], /TheProperVolume.*https:/); return response();
  };
  const client = createAcousticBrainzClient({ cacheDirectory, fetch: fetcher });
  const first = await client.query([id]), second = await client.query([id]);
  assert.equal(first.cached, false); assert.equal(second.cached, true); assert.equal(calls, 1);
  assert.equal(first.responseSha256, hash(JSON.stringify(first.high)));
  const saved = JSON.parse(await readFile(join(cacheDirectory, first.querySha256 + '.json'), 'utf8'));
  assert.ok(!JSON.stringify(saved).includes('metadata'));
});

test('valid empty batches persist and skip future network requests', async t => {
  const cacheDirectory = await directory(t); let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return response({}); };
  assert.deepEqual((await createAcousticBrainzClient({ cacheDirectory, fetch: fetcher }).query([id])).high, {});
  assert.equal((await createAcousticBrainzClient({ cacheDirectory, fetch: fetcher }).query([id])).cached, true); assert.equal(calls, 1);
});

test('cache-only lookup misses never touch network or write a cooldown', async t => {
  const cacheDirectory = await directory(t); let calls = 0;
  const client = createAcousticBrainzClient({ cacheDirectory, fetch: async () => { calls++; throw Error('forbidden network'); } });
  await assert.rejects(client.lookup!([id]), AcousticBrainzCacheMiss); assert.equal(calls, 0);
  assert.deepEqual(await readdir(cacheDirectory), []);
});

test('shared clients serialize inflight requests at least 1.2 seconds apart', async t => {
  const cacheDirectory = await directory(t), time = clock(), starts: number[] = []; let active = 0, maximum = 0;
  const fetcher: typeof fetch = async () => { starts.push(time.now()); active++; maximum = Math.max(active, maximum); await Promise.resolve(); active--; return response({}); };
  const client = () => createAcousticBrainzClient({ cacheDirectory, fetch: fetcher, ...time });
  await Promise.all([client().query([id]), client().query([id2])]);
  assert.equal(maximum, 1); assert.ok(starts[1] - starts[0] >= 1200);
});

test('429 Retry-After persists, while last good cache remains usable', async t => {
  const cacheDirectory = await directory(t), time = clock(); let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return calls === 1 ? response({}) : new Response('provider text', { status: 429, headers: { 'retry-after': '120' } }); };
  const make = () => createAcousticBrainzClient({ cacheDirectory, fetch: fetcher, ...time });
  await make().query([id]);
  await assert.rejects(make().query([id2]), error => error instanceof AcousticBrainzError && error.status === 429 && Date.parse(error.retryAt!) > time.now());
  assert.equal((await make().query([id])).cached, true);
  await assert.rejects(make().query([id2]), error => error instanceof AcousticBrainzError && error.reason === 'cooldown'); assert.equal(calls, 2);
});

test('TTL expiry and future timestamps refresh, and refresh failure preserves last good bytes', async t => {
  const cacheDirectory = await directory(t), time = clock(); let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return calls <= 2 ? response({}) : new Response('', { status: 503 }); };
  const make = () => createAcousticBrainzClient({ cacheDirectory, fetch: fetcher, ...time, cacheTtlMs: 3_600_000 });
  const initial = await make().query([id]), file = join(cacheDirectory, initial.querySha256 + '.json');
  let saved = JSON.parse(await readFile(file, 'utf8')); saved.observedAt = '2099-01-01T00:00:00.000Z'; await writeFile(file, JSON.stringify(saved));
  assert.equal((await make().query([id])).cached, false); assert.equal(calls, 2);
  const prior = await readFile(file); time.advance(3_600_000);
  await assert.rejects(make().query([id]), AcousticBrainzError); assert.deepEqual(await readFile(file), prior);
});

test('cache corruption and unsafe POSIX permissions fail before network', async t => {
  const cacheDirectory = await directory(t); let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return response({}); };
  const client = createAcousticBrainzClient({ cacheDirectory, fetch: fetcher }), result = await client.query([id]);
  const file = join(cacheDirectory, result.querySha256 + '.json'), prior = await readFile(file, 'utf8');
  const changed = JSON.parse(prior); changed.responseSha256 = '0'.repeat(64); await writeFile(file, JSON.stringify(changed));
  await assert.rejects(client.query([id]), AcousticBrainzError); assert.equal(calls, 1);
  if (process.platform !== 'win32') { await writeFile(file, prior); await chmod(file, 0o644); await assert.rejects(client.query([id]), AcousticBrainzError); }
});

test('schema, partial HTTP, oversized and timeout failures expose safe categories only', async t => {
  for (const kind of ['schema', 'partial', 'large', 'timeout']) {
    const cacheDirectory = await directory(t);
    const fetcher: typeof fetch = kind === 'timeout' ? async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Error('raw secret diagnostic')), { once: true })) :
      async () => kind === 'schema' ? response({ [id2]: {} }) : kind === 'partial' ? new Response('', { status: 206 }) :
        new Response('', { headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 1) } });
    await assert.rejects(createAcousticBrainzClient({ cacheDirectory, fetch: fetcher, timeoutMs: 5 }).query([id]), error =>
      error instanceof AcousticBrainzError && error.reason === (kind === 'timeout' ? 'timeout' : kind === 'partial' ? 'http' : 'schema') && !error.message.includes('secret'));
    assert.equal((await readdir(cacheDirectory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).length, 0);
  }
});

test('batch, timeout, interval and TTL options are bounded before requests', async t => {
  const cacheDirectory = await directory(t), fetcher: typeof fetch = async () => response({});
  for (const options of [{ intervalMs: 1199 }, { timeoutMs: 30_001 }, { cacheTtlMs: 3_599_999 }, { cacheTtlMs: 90 * 86_400_000 + 1 }])
    assert.throws(() => createAcousticBrainzClient({ cacheDirectory, fetch: fetcher, ...options }), /bounds/);
  const client = createAcousticBrainzClient({ cacheDirectory, fetch: fetcher });
  await assert.rejects(client.query(Array.from({ length: 13 }, () => id)), AcousticBrainzError);
  await assert.rejects(client.query(['https://private.invalid/id']), AcousticBrainzError);
});

test('full run binds frozen MusicBrainz hash and writes only positive model-estimate moods with provenance', async t => {
  const paths = await runFixture(t), progress: AcousticProgress[] = [];
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: async () => response() });
  const output = await runPublicAcousticBrainzCatalog({ ...paths, client, onProgress: value => progress.push(value) });
  assert.equal(output.decision, 'candidate'); assert.equal(output.sourceMusicBrainz.sha256, paths.musicBrainzSha256);
  assert.deepEqual(output.credits, [{ creditKey: songCreditKey({ artist: 'Example Artist', title: 'Example Song' }), genres: [], styles: [], moods: ['happy'],
    metadataEvidence: { moods: { basis: 'model-estimate', source: 'acousticbrainz', ids: [id] } } }]);
  assert.ok(validDiscoverEvidence(output.credits[0].metadataEvidence)); assert.deepEqual(output.evidence[0].moods, [{ label: 'happy', probability: .8 }]);
  assert.ok(!JSON.stringify(output).includes('releaseYear')); assert.ok(!JSON.stringify(progress).includes('Example Artist'));
  assert.deepEqual(JSON.parse(await readFile(paths.outputFile, 'utf8')), output);
  if (process.platform !== 'win32') assert.equal((await lstat(paths.outputFile)).mode & 0o777, 0o600);
  await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, client }), /already exists/);
});

test('bad frozen source hash stops before any provider work', async t => {
  const paths = await runFixture(t); let calls = 0;
  await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, musicBrainzSha256: '0'.repeat(64), client: { async query() { calls++; throw Error('should not call'); } } }), /SHA changed/);
  assert.equal(calls, 0); await assert.rejects(lstat(paths.outputFile), { code: 'ENOENT' });
});

test('bounded transient retries resume and permanent schema errors do not retry or write output', async t => {
  for (const kind of ['transient', 'schema', 'repeated']) {
    const paths = await runFixture(t), time = clock(); let calls = 0;
    const base = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: async () => response(), ...time });
    const client = { async query(ids: readonly string[]) {
      calls++; if (kind === 'schema') throw new AcousticBrainzError('schema');
      if (calls === 1 || kind === 'repeated') throw new AcousticBrainzError('http', new Date(time.now() + 120_000).toISOString(), 503);
      return base.query(ids);
    } };
    const run = runPublicAcousticBrainzCatalog({ ...paths, client, ...time });
    if (kind === 'transient') { assert.equal((await run).credits.length, 1); assert.equal(calls, 2); }
    else { await assert.rejects(run, AcousticBrainzError); assert.equal(calls, kind === 'repeated' ? 3 : 1); await assert.rejects(lstat(paths.outputFile), { code: 'ENOENT' }); }
  }
});

test('network budget resumes cached prefixes and cache-only harvest reports honest partial coverage', async t => {
  const records = Array.from({ length: 25 }, (_, n) => ({ id: '00000000-0000-0000-0000-' + (n + 1).toString(16).padStart(12, '0'), artist: 'Artist ' + String(n).padStart(2, '0'), title: 'Song' }));
  const paths = await runFixture(t, records), time = clock(); let calls = 0;
  const fetcher: typeof fetch = async input => { calls++; const ids = new URL(String(input)).searchParams.get('recording_ids')!.split(';');
    return response(Object.fromEntries(ids.map(id => [id, { 0: { highlevel: { mood_happy: { value: 'happy', probability: .8 } } } }]))); };
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: fetcher, ...time });
  const first = await runPublicAcousticBrainzCatalog({ ...paths, client, maxNetworkBatches: 1 });
  assert.equal(calls, 1); assert.equal(first.counts.queriedRecordings, 12); assert.equal(first.counts.unobservedCredits, 13);
  assert.equal(first.providerCoverage.mode, 'partial'); assert.equal(first.providerCoverage.budgetSkippedBatches, 2);
  const harvested = await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.harvest', client, cacheOnly: true });
  assert.equal(calls, 1); assert.equal(harvested.credits.length, 12); assert.equal(harvested.providerCoverage.mode, 'partial');
  assert.equal(harvested.providerCoverage.cacheMissBatches, 2); assert.equal(harvested.counts.noPositiveMoodCredits, 0);
  const second = await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.second', client, maxNetworkBatches: 1 });
  assert.equal(calls, 2); assert.equal(second.counts.queriedRecordings, 24); assert.equal(second.providerCoverage.mode, 'partial');
  const final = await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.last', client, maxNetworkBatches: 1 });
  assert.equal(calls, 3); assert.equal(final.counts.queriedRecordings, 25); assert.equal(final.counts.unobservedCredits, 0);
  assert.equal(final.providerCoverage.mode, 'complete'); assert.equal(final.credits.length, 25);
});

test('prefix budget and absent cache leave unobserved records unknown rather than negative mood claims', async t => {
  const paths = await runFixture(t);
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: async () => { throw Error('network forbidden'); } });
  const output = await runPublicAcousticBrainzCatalog({ ...paths, client, cacheOnly: true, maxBatches: 1 });
  assert.equal(output.providerCoverage.mode, 'partial'); assert.equal(output.counts.unobservedCredits, 1);
  assert.equal(output.counts.noPositiveMoodCredits, 0); assert.deepEqual(output.credits, []);
  await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.invalid', client, maxNetworkBatches: -1 }), /budget/);
});

test('frozen source symlinks are rejected', { skip: process.platform === 'win32' }, async t => {
  const paths = await runFixture(t), link = join(paths.musicBrainzFile, '..', 'source-link'); await symlink(paths.musicBrainzFile, link);
  await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, musicBrainzFile: link }), AcousticBrainzError);
});

test('stable recording observations survive insertion, reorder, removal and reintroduction without changing proof age', async t => {
  let paths = await runFixture(t, Array.from({ length: 12 }, (_, n) => record(n + 1)));
  const time = clock(), calls: string[][] = [], client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: happyFetcher(calls), ...time });
  const first = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, maxNetworkBatches: 1 });
  time.advance(120_000);
  paths = await replaceFixture(paths, [record(99, 'A first inserted artist'), ...Array.from({ length: 12 }, (_, n) => record(12 - n))]);
  const inserted = await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.inserted', client, ...time, maxNetworkBatches: 1 });
  assert.equal(inserted.credits.length, 13); assert.equal(calls.length, 2); assert.deepEqual(calls[1], [record(99).id]);
  for (const prior of first.evidence) assert.deepEqual(inserted.evidence.find(row => row.mbid === prior.mbid), prior);
  assert.deepEqual(inserted.unobservedRecordings, []);
  paths = await replaceFixture(paths, [record(99, 'A first inserted artist')]);
  assert.equal((await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.removed', client, ...time, cacheOnly: true })).credits.length, 1);
  paths = await replaceFixture(paths, [record(1), record(99, 'A first inserted artist')]);
  const returned = await runPublicAcousticBrainzCatalog({ ...paths, outputFile: paths.outputFile + '.returned', client, ...time, cacheOnly: true });
  assert.equal(returned.credits.length, 2); assert.equal(calls.length, 2);
  assert.deepEqual(returned.evidence.find(row => row.mbid === record(1).id), first.evidence.find(row => row.mbid === record(1).id));
  assert.ok(returned.queries.every(row => Object.keys(row).sort().join(',') === 'endpoint,licence,licenceUrl,observedAt,querySha256,responseSha256'));
});

test('legacy batches bootstrap individual positive and omitted observations across changed cohort without renewing freshness', async t => {
  const paths = await runFixture(t, [record(1), record(2), record(3)]), time = clock(); let calls = 0;
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, ...time, fetch: async () => { calls++;
    return response({ [record(1).id]: { 0: { highlevel: { mood_happy: { value: 'happy', probability: .8 } } } } }); } });
  const original = await client.query([record(1).id, record(2).id]);
  time.advance(120_000);
  const result = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true });
  assert.equal(calls, 1); assert.equal(result.counts.queriedRecordings, 2); assert.equal(result.counts.noPositiveMoodCredits, 1);
  assert.deepEqual(result.unobservedRecordings, [{ creditKey: songCreditKey(record(3)), mbid: record(3).id }]);
  assert.deepEqual(result.queries, [{ querySha256: original.querySha256, responseSha256: original.responseSha256,
    observedAt: original.observedAt, endpoint: original.endpoint, licence: original.licence, licenceUrl: original.licenceUrl }]);
  const empty = JSON.parse(await readFile(join(paths.cacheDirectory, 'recordings-v1', record(2).id + '.json'), 'utf8'));
  assert.equal(empty.status, 'empty'); assert.equal(empty.observedAt, original.observedAt);
  const rerun = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true, outputFile: paths.outputFile + '.again' });
  assert.equal(rerun.counts.queriedRecordings, 2); assert.equal(calls, 1); assert.deepEqual(rerun.queries, result.queries);
});

test('expired observations are explicitly unobserved until bounded eventual catchup, without retaining old mood evidence', async t => {
  const paths = await runFixture(t, Array.from({ length: 13 }, (_, n) => record(n + 1))), time = clock(), calls: string[][] = [];
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: happyFetcher(calls), ...time, cacheTtlMs: 3_600_000 });
  const first = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000 });
  assert.equal(first.credits.length, 13);
  const entry = join(paths.cacheDirectory, 'recordings-v1', record(1).id + '.json'), old = await readFile(entry);
  time.advance(3_600_000);
  const stale = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000, cacheOnly: true, outputFile: paths.outputFile + '.stale' });
  assert.equal(stale.unobservedRecordings.length, 13); assert.equal(stale.credits.length, 0); assert.equal(stale.counts.noPositiveMoodCredits, 0);
  assert.deepEqual(await readFile(entry), old);
  const partial = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000, maxNetworkBatches: 1, outputFile: paths.outputFile + '.partial' });
  assert.equal(partial.credits.length, 12); assert.equal(partial.unobservedRecordings.length, 1);
  const final = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000, maxNetworkBatches: 1, outputFile: paths.outputFile + '.final' });
  assert.equal(final.credits.length, 13); assert.deepEqual(final.unobservedRecordings, []); assert.equal(calls.length, 4);
});

test('changed or ambiguous MBID mappings cannot reuse old observations or mislabel unobserved identities', async t => {
  let paths = await runFixture(t, [record(1)]); const time = clock(), calls: string[][] = [];
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: happyFetcher(calls), ...time });
  await runPublicAcousticBrainzCatalog({ ...paths, client, ...time });
  paths = await replaceFixture(paths, [{ ...record(1), id: record(2).id }]);
  const changed = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true, outputFile: paths.outputFile + '.changed' });
  assert.deepEqual(changed.unobservedRecordings, [{ creditKey: songCreditKey(record(1)), mbid: record(2).id }]); assert.equal(changed.credits.length, 0);
  paths = await replaceFixture(paths, [record(1), { ...record(1), id: record(2).id }]);
  const ambiguous = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true, outputFile: paths.outputFile + '.ambiguous' });
  assert.equal(ambiguous.counts.ambiguousCredits, 1); assert.deepEqual(ambiguous.unobservedRecordings, []); assert.equal(calls.length, 1);
});

test('per-recording proof, reference binding and unsafe link corruption reject before provider access', async t => {
  for (const kind of ['proof', 'binding', 'hardlink']) {
    const paths = await runFixture(t, [record(1)]), time = clock(), calls: string[][] = [];
    const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: happyFetcher(calls), ...time });
    await runPublicAcousticBrainzCatalog({ ...paths, client, ...time });
    const file = join(paths.cacheDirectory, 'recordings-v1', record(1).id + '.json'), value = JSON.parse(await readFile(file, 'utf8'));
    if (kind === 'proof') await writeFile(join(paths.cacheDirectory, 'recording-proofs-v1', value.proofSha256 + '.json'), '{}');
    else if (kind === 'binding') { value.recordingMbid = record(2).id; await writeFile(file, JSON.stringify(value)); }
    else await link(file, file + '.link');
    await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, client, ...time, outputFile: paths.outputFile + '.unsafe' }), AcousticBrainzError);
    assert.equal(calls.length, 1);
  }
});

test('freshest original observation wins and conflicting same-time proofs fail closed', async t => {
  for (const sameTime of [false, true]) {
    const paths = await runFixture(t, [record(1), record(2)]), time = clock(); let calls = 0;
    const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, ...time, fetch: async input => {
      calls++; const ids = new URL(String(input)).searchParams.get('recording_ids')!.split(';');
      return response({ [record(1).id]: { 0: { highlevel: { mood_happy: { value: calls === 1 ? 'happy' : 'sad', probability: .8 } } } } }); } });
    const prior = await client.query([record(1).id]);
    const priorBytes = await readFile(join(paths.cacheDirectory, prior.querySha256 + '.json'));
    if (!sameTime) time.advance(120_000);
    const next = await client.query([record(1).id, record(2).id]);
    if (sameTime) {
      // The client enforces pacing; reproduce two separately valid source observations at the same UTC instant.
      const file = join(paths.cacheDirectory, next.querySha256 + '.json'), data = JSON.parse(await readFile(file, 'utf8'));
      data.observedAt = prior.observedAt; await writeFile(file, JSON.stringify(data));
      await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true }), AcousticBrainzError);
    } else {
      const result = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheOnly: true });
      assert.deepEqual(result.credits[0].moods, ['sad']); assert.equal(result.evidence[0].observedAt, next.observedAt);
    }
    assert.deepEqual(await readFile(join(paths.cacheDirectory, prior.querySha256 + '.json')), priorBytes); assert.equal(calls, 2);
  }
});

test('default60 newly successful batches cap holds while an inserted record preserves all prior observations', async t => {
  let paths = await runFixture(t, Array.from({ length: 721 }, (_, n) => record(n + 1))), time = clock(), calls: string[][] = [];
  const client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, fetch: happyFetcher(calls), ...time });
  const first = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time });
  assert.equal(first.credits.length, 720); assert.equal(first.unobservedRecordings.length, 1); assert.equal(calls.length, 60);
  paths = await replaceFixture(paths, [record(999, 'A first inserted artist'), ...Array.from({ length: 721 }, (_, n) => record(n + 1))]);
  const next = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, maxNetworkBatches: 1, outputFile: paths.outputFile + '.inserted' });
  assert.equal(next.credits.length, 722); assert.equal(calls.length, 61); assert.deepEqual(calls[60], [record(721).id, record(999).id]);
  await assert.rejects(runPublicAcousticBrainzCatalog({ ...paths, client, ...time, maxNetworkBatches: 61, outputFile: paths.outputFile + '.invalid' }), /budget/);
});

test('an observation that expires during another provider request is unobserved at final classification', async t => {
  let paths = await runFixture(t, [record(1)]); const time = clock(), calls: string[][] = [];
  const happy = happyFetcher(calls), client = createAcousticBrainzClient({ cacheDirectory: paths.cacheDirectory, ...time, cacheTtlMs: 3_600_000,
    fetch: async (input, init) => { if (calls.length) time.advance(1000); return happy(input, init); } });
  await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000 });
  time.advance(3_599_500); paths = await replaceFixture(paths, [record(1), record(2)]);
  const result = await runPublicAcousticBrainzCatalog({ ...paths, client, ...time, cacheTtlMs: 3_600_000, outputFile: paths.outputFile + '.late' });
  assert.equal(calls.length, 2); assert.deepEqual(calls[1], [record(2).id]);
  assert.deepEqual(result.unobservedRecordings, [{ creditKey: songCreditKey(record(1)), mbid: record(1).id }]);
  assert.equal(result.credits.length, 1); assert.equal(result.evidence[0].mbid, record(2).id);
});
