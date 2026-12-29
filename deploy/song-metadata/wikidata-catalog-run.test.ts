import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { enrichWikidataCatalog, WIKIDATA_ENDPOINT, WikidataCooldownError, WikidataQueryError,
  type WikidataQueryClient, type WikidataBinding } from './wikidata-catalog';
import { preparePublicWikidataCatalog, readPreparedPublicWikidataCatalog, runPublicWikidataCatalog,
  wikidataArtistFallbackReferences, type WikidataRunProgress } from './wikidata-catalog-run';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function snapshot(records: unknown[]) {
  const catalogRevision = '37';
  return { version: 1, source: 'karaoke-nerds-public-projection', catalogRevision,
    sourceDataSha256: hash(JSON.stringify({ catalogRevision, records })), records };
}
const literal = (value: string) => ({ type: 'literal' as const, value, 'xml:lang': 'en' });
const uri = (qid: string) => ({ type: 'uri' as const, value: 'http://www.wikidata.org/entity/' + qid });
function provider(before?: () => void): WikidataQueryClient {
  return { async query(query) {
    before?.();
    assert.ok(!query.includes('SELECT DISTINCT ?requested ?artist ?work'), 'direct song calls default off');
    const rows: WikidataBinding[] = query.includes('SELECT DISTINCT ?genre ?node') ? query.includes('wd:Q10 ') ? [
      { genre: uri('Q10'), node: uri('Q10'), nodeLabel: literal('indie rock'), parent: uri('Q20'), parentLabel: literal('rock music') }
    ] : [{ genre: uri('Q20'), node: uri('Q20'), nodeLabel: literal('rock music') }] : [{ requested: literal('Example Artist'), artist: uri('Q1'), artistLabel: literal('Example Artist'),
      mbid: { type: 'literal', value: 'e1c1e70d-ba66-4f08-a26b-05fb748758b1' }, genre: uri('Q10'), genreLabel: literal('indie rock') }];
    return { querySha256: hash(query), observedAt: '2026-12-29T00:00:00.000Z', licence: 'CC0-1.0',
      licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/', endpoint: WIKIDATA_ENDPOINT, cached: true,
      response: { head: { vars: [...new Set(rows.flatMap(Object.keys))] }, results: { bindings: rows } } };
  } };
}
async function fixture(t: { after: (fn: () => Promise<unknown>) => void }, records: unknown[] = [{ artist: 'Example Artist', title: 'Song' }]) {
  const directory = await mkdtemp(join(tmpdir(), 'wikidata-run-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputFile = join(directory, 'input.json'), outputFile = join(directory, 'output.json'), cacheDirectory = join(directory, 'cache');
  await writeFile(inputFile, JSON.stringify(snapshot(records))); return { inputFile, outputFile, cacheDirectory };
}

test('public input cleanup normalizes whitespace and safely counts unsupported rows', () => {
  const result = preparePublicWikidataCatalog(snapshot([
    { artist: ' Example\tArtist ', title: 'Cafe\u0301\n Song' }, null,
    { artist: 'A', title: 'B', privatePath: '/private' }, { artist: 'A\u200bB', title: 'B' },
    { artist: 'A\u0001B', title: 'B' }, { artist: ' ', title: 'B' }, { artist: 'A', title: 'B'.repeat(501) }
  ]));
  assert.deepEqual(result.records, [{ artist: 'Example Artist', title: 'Café Song' }]);
  assert.deepEqual(result.counts, { inputRows: 7, acceptedRows: 1, normalizedRows: 1, skippedRows: 6,
    skippedInvalidRow: 1, skippedUnsupportedFields: 1, skippedControls: 2, skippedEmpty: 1, skippedTooLong: 1 });
});

test('snapshot source/digest and at least one supported public row are required', () => {
  const good = snapshot([{ artist: 'A', title: 'B' }]);
  assert.throws(() => preparePublicWikidataCatalog({ ...good, source: 'private-library' }), /Invalid/);
  assert.throws(() => preparePublicWikidataCatalog({ ...good, records: [{ artist: 'Changed', title: 'B' }] }), /changed/);
  assert.throws(() => preparePublicWikidataCatalog(snapshot([{ artist: '\u200b', title: 'B' }])), /No supported/);
});

test('supplemental references use the resolved artist taxonomy and only artist-fallback evidence', async () => {
  const result = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], { client: provider() });
  result.credits[0].genres = ['unrelated song field'];
  assert.deepEqual(wikidataArtistFallbackReferences(result), [{ artist: 'Example Artist', genres: ['Rock'], styles: ['indie rock'],
    metadataEvidence: { genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q1'] },
      styles: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q1'] } } }]);
  result.artistReferences.push(result.artistReferences[0]);
  assert.throws(() => wikidataArtistFallbackReferences(result), /ambiguous/);
});

test('run writes the complete candidate once with count-only progress and no network in this fixture', async t => {
  const paths = await fixture(t), progress: WikidataRunProgress[] = [];
  const result = await runPublicWikidataCatalog({ ...paths, client: provider(), onProgress: value => progress.push(value) });
  assert.equal(result.directSongs, false); assert.equal(result.catalogRevision, '37');
  assert.equal(result.counts.classifiedCredits, 1); assert.equal(result.supplementalArtistReferences.length, 1);
  assert.equal(result.evidence[0].basis, 'artist-fallback'); assert.match(result.inputFileSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(await readFile(paths.outputFile, 'utf8')), result);
  if (process.platform !== 'win32') assert.equal((await lstat(paths.outputFile)).mode & 0o777, 0o600);
  assert.ok(progress.some(row => row.phase === 'complete')); assert.ok(!JSON.stringify(progress).includes('Example Artist'));
  let calls = 0;
  await assert.rejects(runPublicWikidataCatalog({ ...paths, client: provider(() => calls++) }), /already exists/);
  assert.equal(calls, 0);
});

test('bounded transient cooldown retries resume the same query and preserve successful cached batches', async t => {
  const paths = await fixture(t), base = provider(), progress: WikidataRunProgress[] = [];
  let now = 1_800_000_000_000, calls = 0;
  const client: WikidataQueryClient = { async query(query) {
    calls++; if (calls === 1) throw new WikidataCooldownError(new Date(now + 120_000).toISOString(), 'http', 503);
    return base.query(query);
  } };
  const result = await runPublicWikidataCatalog({ ...paths, client, now: () => now, sleep: async ms => { now += ms; }, onProgress: value => progress.push(value) });
  assert.equal(result.counts.classifiedCredits, 1); assert.equal(calls, 4);
  assert.equal(progress.find(row => row.phase === 'cooldown')?.status, 503);
  assert.equal(progress.find(row => row.phase === 'cooldown')?.retryAfterMs, 120_000);
});

test('runner forwards prefix and zero new artist budget through cache lookup but queries required graph', async t => {
  const records = [{ artist: 'Example Artist', title: 'Song' }, ...Array.from({ length: 25 }, (_, n) => ({ artist: 'Z Artist ' + String(n).padStart(2, '0'), title: 'Song' }))];
  const paths = await fixture(t, records), base = provider(); let lookups = 0, graphQueries = 0;
  const client: WikidataQueryClient = {
    async lookup(query) { lookups++; assert.ok(query.includes('SELECT DISTINCT ?requested ?artist ?artistLabel')); return base.query(query); },
    async query(query) { graphQueries++; assert.ok(query.includes('SELECT DISTINCT ?genre ?node')); return base.query(query); }
  };
  const output = await runPublicWikidataCatalog({ ...paths, client, maxArtistBatches: 1, maxNetworkArtistBatches: 0 });
  assert.equal(lookups, 1); assert.equal(graphQueries, 2); assert.equal(output.counts.inputCredits, 26);
  assert.equal(output.providerCoverage.mode, 'partial'); assert.equal(output.providerCoverage.observedArtists, 25);
  assert.equal(output.providerCoverage.unobservedArtists, 1); assert.equal(output.providerCoverage.genreGraphComplete, true);
  assert.deepEqual(output.credits[0].styles, ['indie rock']); assert.equal(output.supplementalArtistReferences.length, 1);
});

test('schema errors never retry, repeated provider failures and excessive Retry-After stop without output', async t => {
  for (const kind of ['schema', 'repeat', 'long']) {
    const paths = await fixture(t); let calls = 0, now = 1_800_000_000_000;
    const client: WikidataQueryClient = { async query() { calls++;
      if (kind === 'schema') throw new WikidataQueryError('schema');
      throw new WikidataCooldownError(new Date(now + (kind === 'long' ? 900_001 : 1000)).toISOString(), 'http', 503);
    } };
    await assert.rejects(runPublicWikidataCatalog({ ...paths, client, now: () => now, sleep: async ms => { now += ms; } }));
    assert.equal(calls, kind === 'repeat' ? 3 : 1);
    await assert.rejects(lstat(paths.outputFile), { code: 'ENOENT' });
  }
});

test('input symlinks are rejected before reading', { skip: process.platform === 'win32' }, async t => {
  const paths = await fixture(t); const link = join(paths.cacheDirectory, '..', 'input-link'); await symlink(paths.inputFile, link);
  await assert.rejects(readPreparedPublicWikidataCatalog(link), /Invalid/);
});
