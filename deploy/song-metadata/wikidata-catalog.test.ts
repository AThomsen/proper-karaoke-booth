import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { songCreditKey } from './enrichment-model';
import { validDiscoverEvidence } from './discover-projection';
import { classifyWikidataGenres, createWikidataQueryClient, enrichWikidataCatalog, wikidataArtistQuery,
  wikidataGenreQuery, wikidataArtistKey, resolveWikidataGenreGraph, wikidataSongQuery, WikidataCooldownError, WikidataQueryError, WikidataCacheMiss, WIKIDATA_ENDPOINT,
  type WikidataBinding, type WikidataQueryClient, type WikidataQueryResult } from './wikidata-catalog';

const mbid = 'e1c1e70d-ba66-4f08-a26b-05fb748758b1';
const otherMbid = 'e1c1e70d-ba66-4f08-a26b-05fb748758b2';
const term = (value: string) => ({ type: 'literal' as const, value, 'xml:lang': 'en' });
const uri = (qid: string) => ({ type: 'uri' as const, value: 'http://www.wikidata.org/entity/' + qid });
const artistRow = (overrides: WikidataBinding = {}): WikidataBinding => ({ requested: term('Example Artist'), artist: uri('Q1'),
  artistLabel: term('Example Artist'), mbid: { type: 'literal', value: mbid }, genre: uri('Q10'), genreLabel: term('indie rock'), ...overrides });
const ancestor = (genre = 'Q10', parent = 'Q20', parentLabel = 'rock music'): WikidataBinding => ({ genre: uri(genre), node: uri(genre),
  nodeLabel: term(genre === 'Q10' ? 'indie rock' : 'jazz'), parent: uri(parent), parentLabel: term(parentLabel) });
const payload = (rows: WikidataBinding[]) => ({ head: { vars: [...new Set(rows.flatMap(Object.keys))] }, results: { bindings: rows } });
const network = (rows: WikidataBinding[]) => new Response(JSON.stringify(payload(rows)), { headers: { 'content-type': 'application/sparql-results+json' } });
const result = (query: string, rows: WikidataBinding[]): WikidataQueryResult => ({ querySha256: createHash('sha256').update(query).digest('hex'),
  observedAt: '2026-12-29T01:02:03.000Z', licence: 'CC0-1.0', licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
  endpoint: WIKIDATA_ENDPOINT, response: payload(rows), cached: false });
function client(rows: WikidataBinding[] = [artistRow()], songs: WikidataBinding[] = []): WikidataQueryClient {
  return { async query(query) { return result(query, query.includes('SELECT DISTINCT ?genre ?node') ? [ancestor(), ancestor('Q11', 'Q21', 'pop music'), ancestor('Q12', 'Q22', 'jazz')].filter(row => query.includes('wd:' + row.genre.value.split('/').at(-1) + ' ')) :
    query.includes('SELECT DISTINCT ?requested ?artist ?work') ? songs : rows); } };
}

test('queries contain only escaped names, bounded batches, fixed properties and verified song class', () => {
  const hostile = 'Name" } UNION { SERVICE <http://127.0.0.1/> ?s ?p ?o } #';
  assert.ok(wikidataArtistQuery([hostile]).includes(JSON.stringify(hostile) + '@en'));
  assert.match(wikidataArtistQuery(['Example Artist']), /wdt:P434/);
  assert.match(wikidataSongQuery([{ title: 'One song', artistQid: 'Q1' }]), /wdt:P175/);
  assert.match(wikidataSongQuery([{ title: 'One song', artistQid: 'Q1' }]), /wd:Q7366/);
  assert.match(wikidataGenreQuery(['Q10']), /VALUES \?genre \{ wd:Q10 \} BIND\(\?genre AS \?node\)/);
  assert.doesNotMatch(wikidataGenreQuery(['Q10']), /UNION|wdt:P279\//);
  assert.throws(() => wikidataArtistQuery(['bad\nname']), /bounded/);
  assert.throws(() => wikidataArtistQuery(Array.from({ length: 26 }, (_, n) => 'Artist ' + n)), /25/);
  assert.throws(() => wikidataGenreQuery(['Q1> SERVICE <http://localhost>']), /Invalid/);
  assert.throws(() => wikidataSongQuery([{ title: 'Song', artistQid: 'https://evil.example/Q1' }]), /Invalid/);
});

test('artist fallback retains public P434 references, source evidence and exact source style', async () => {
  const output = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Example Song' }], { client: client() });
  assert.equal(output.decision, 'candidate');
  assert.equal(output.artistReferences[0].musicBrainzArtistId, mbid);
  assert.equal(output.artistReferences[0].qid, 'Q1');
  assert.deepEqual(output.credits[0].genres, ['Rock']);
  assert.deepEqual(output.credits[0].styles, ['indie rock']);
  assert.deepEqual(output.credits[0].moods, []);
  assert.deepEqual(output.credits[0].metadataEvidence?.genres, { basis: 'artist-fallback', source: 'wikidata', ids: ['Q1'] });
  assert.ok(validDiscoverEvidence(output.credits[0].metadataEvidence));
  assert.equal(output.evidence[0].basis, 'artist-fallback');
  assert.ok(output.evidence[0].queryEvidence.every(row => row.licence === 'CC0-1.0' && /^[0-9a-f]{64}$/.test(row.querySha256)));
  assert.equal(output.credits[0].creditKey, songCreditKey({ artist: 'Example Artist', title: 'Example Song' }));
});

test('ambiguous artist QIDs and ambiguous P434 identities never classify credits', async () => {
  for (const extra of [artistRow({ artist: uri('Q2') }), artistRow({ mbid: { type: 'literal', value: otherMbid } })]) {
    const output = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], { client: client([artistRow(), extra]) });
    assert.equal(output.artistReferences.length, 0); assert.equal(output.credits.length, 0);
    assert.equal(output.counts.ambiguousArtists, 1); assert.equal(output.counts.ambiguousCredits, 1);
  }
});

test('invalid attributable P434 quarantines the whole artist including valid siblings, not unrelated credits', async () => {
  const invalid = artistRow({ mbid: { type: 'literal', value: 'not-a-canonical-mbid' } });
  for (const rows of [[artistRow(), invalid], [invalid, artistRow()]]) {
    const output = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }, { artist: 'Other Artist', title: 'Other Song' }], {
      client: client([...rows, artistRow({ requested: term('Other Artist'), artist: uri('Q2'), mbid: { type: 'literal', value: otherMbid } })]) });
    assert.equal(output.artistReferences.length, 1); assert.equal(output.artistReferences[0].artist, 'Other Artist');
    assert.equal(output.credits.length, 1); assert.equal(output.counts.quarantinedArtists, 1); assert.equal(output.counts.quarantinedArtistRows, 1);
    assert.equal(output.counts.unknownArtists, 1); assert.equal(output.counts.unknownCredits, 1); assert.equal(output.counts.ambiguousCredits, 0);
  }
});

test('requested public names up to 500 characters are accepted, unexpected or foreign artist identities remain fatal', async () => {
  const name = 'A'.repeat(200);
  const output = await enrichWikidataCatalog([{ artist: name, title: 'Song' }], { client: client([artistRow({ requested: term(name) })]) });
  assert.equal(output.artistReferences[0].artist, name);
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], { client: client([artistRow({ requested: term('Other Artist') })]) }), /Unexpected/);
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], {
    client: client([artistRow({ artist: { type: 'uri', value: 'https://foreign.invalid/entity/Q1' } })]) }), /Unexpected/);
});

test('a direct exact-title P175 song genre is preferred and is still an outer review candidate', async () => {
  const songs = [{ requested: term('Example Song'), artist: uri('Q1'), work: uri('Q30'), genre: uri('Q12'), genreLabel: term('jazz') }];
  const output = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Example Song' }], { client: client([artistRow()], songs), directSongs: true });
  assert.deepEqual(output.credits[0].genres, ['Jazz']); assert.deepEqual(output.credits[0].styles, []);
  assert.equal(output.evidence[0].basis, 'direct-song'); assert.equal(output.evidence[0].workQid, 'Q30');
  assert.deepEqual(output.credits[0].metadataEvidence?.genres?.ids, ['Q30', 'Q1']);
  assert.equal(output.decision, 'candidate');
});

test('ambiguous direct song entities are rejected rather than choosing a work or genre', async () => {
  const base = { requested: term('Song'), artist: uri('Q1'), genre: uri('Q12'), genreLabel: term('jazz') };
  const output = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], {
    client: client([artistRow()], [{ ...base, work: uri('Q30') }, { ...base, work: uri('Q31') }]), directSongs: true });
  assert.equal(output.credits.length, 0); assert.equal(output.counts.ambiguousCredits, 1);
});

test('unknown labels, genre-name substrings and disconnected roots do not invent taxonomy or moods', () => {
  const genres = [{ qid: 'Q10', label: 'rocklike happy sounds' }];
  assert.deepEqual(classifyWikidataGenres(genres, { labels: { Q20: 'rock music' }, edges: [] }),
    { genres: [], styles: [], moods: [], unknown: genres });
  assert.deepEqual(classifyWikidataGenres([{ qid: 'Q10', label: 'indie rock' }], {
    labels: { Q20: 'rock music' }, edges: [{ child: 'Q10', parent: 'Q20' }, { child: 'Q20', parent: 'Q10' }] }).genres, ['Rock']);
  assert.throws(() => classifyWikidataGenres(Array.from({ length: 41 }, (_, n) => ({ qid: 'Q' + (n + 1), label: 'Style ' + n })), { labels: {}, edges: [] }), /Too many/);
});

test('query cache resumes by query SHA and never repeats cached network requests', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-cache-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let calls = 0;
  const fetcher: typeof fetch = async (input, options) => {
    calls++; const url = new URL(String(input)); assert.equal(url.origin + url.pathname, WIKIDATA_ENDPOINT);
    assert.equal(options?.redirect, 'error'); assert.equal(options?.credentials, 'omit');
    assert.match((options?.headers as Record<string, string>)['User-Agent'], /TheProperVolume.*https:/);
    return network([artistRow()]);
  };
  const query = wikidataArtistQuery(['Example Artist']);
  assert.equal((await createWikidataQueryClient({ cacheDirectory, fetch: fetcher }).query(query)).cached, false);
  assert.equal((await createWikidataQueryClient({ cacheDirectory, fetch: fetcher }).query(query)).cached, true);
  assert.equal(calls, 1); assert.equal((await readdir(cacheDirectory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).length, 1);
});

test('fresh-cache lookup never makes HTTP requests or writes a cooldown on missing and stale cache', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-lookup-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let calls = 0, now = Date.parse('2026-12-29T00:00:00Z');
  const fetcher: typeof fetch = async () => { calls++; return network([]); };
  const api = createWikidataQueryClient({ cacheDirectory, fetch: fetcher, now: () => now, sleep: async ms => { now += ms; }, cacheTtlMs: 3_600_000 });
  const query = wikidataArtistQuery(['A']);
  await assert.rejects(api.lookup!(query), WikidataCacheMiss); assert.equal(calls, 0); assert.deepEqual(await readdir(cacheDirectory), []);
  await api.query(query); assert.equal((await api.lookup!(query)).cached, true); assert.equal(calls, 1);
  now += 3_600_000; await assert.rejects(api.lookup!(query), WikidataCacheMiss); assert.equal(calls, 1);
  assert.ok(!(await readdir(cacheDirectory)).includes('cooldown-v1.json'));
});

test('bounded artist passes keep the full catalog unknown remainder and query real ancestry for observed styles', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-budget-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  const catalog = Array.from({ length: 51 }, (_, n) => ({ artist: 'Artist ' + String(n).padStart(2, '0'), title: 'Song' }));
  let now = Date.parse('2026-12-29T00:00:00Z'), artistCalls = 0, graphCalls = 0;
  const fetcher: typeof fetch = async input => {
    const query = new URL(String(input)).searchParams.get('query')!;
    if (query.includes('SELECT DISTINCT ?genre ?node')) { graphCalls++; return network(query.includes('wd:Q10 ') ? [ancestor()] :
      [{ genre: uri('Q20'), node: uri('Q20'), nodeLabel: term('rock music') }]); }
    artistCalls++;
    const names = [...query.matchAll(/("(?:[^"\\]|\\.)*")@en/g)].map(match => JSON.parse(match[1]) as string);
    return network(names.map(name => artistRow({ requested: term(name) })));
  };
  const api = createWikidataQueryClient({ cacheDirectory, fetch: fetcher, now: () => now, sleep: async ms => { now += ms; } });
  const first = await enrichWikidataCatalog(catalog, { client: api, maxArtistBatches: 1, maxNetworkArtistBatches: 1 });
  assert.equal(first.counts.inputCredits, 51); assert.equal(first.counts.uniqueArtists, 51); assert.equal(first.counts.observedArtists, 25);
  assert.equal(first.counts.unobservedArtists, 26); assert.equal(first.counts.unknownCredits, 26);
  assert.equal(first.providerCoverage.mode, 'partial'); assert.equal(first.providerCoverage.genreGraphComplete, true);
  assert.equal(first.providerCoverage.genreBatchesQueried, 2); assert.deepEqual(first.credits[0].genres, ['Rock']);
  assert.deepEqual(first.credits[0].styles, ['indie rock']); assert.equal(graphCalls, 2);
  const second = await enrichWikidataCatalog(catalog, { client: api, maxNetworkArtistBatches: 1 });
  assert.equal(second.counts.observedArtists, 50); assert.equal(second.counts.unobservedArtists, 1); assert.equal(artistCalls, 2);
  assert.equal(second.providerCoverage.cachedArtistBatches, 1); assert.equal(second.providerCoverage.networkArtistBatches, 1);
  const last = await enrichWikidataCatalog(catalog, { client: api, maxNetworkArtistBatches: 1 });
  assert.equal(last.counts.observedArtists, 51); assert.equal(last.providerCoverage.mode, 'complete'); assert.equal(artistCalls, 3);
  assert.equal(graphCalls, 2, 'the required unchanged ancestry queries are reused from validated cache');
});

test('direct-parent graph walks four queried layers and retains every actual propagation query as evidence', async () => {
  const calls: string[][] = [], labels: Record<string, string> = { Q10: 'indie rock', Q11: 'source style', Q12: 'source parent', Q13: 'source category', Q14: 'rock music' };
  const graphClient: WikidataQueryClient = { async query(query) {
    assert.doesNotMatch(query, /UNION|wdt:P279\//);
    const ids = [...query.matchAll(/wd:(Q[1-9][0-9]*)\b/g)].map(match => match[1]); calls.push(ids);
    return result(query, ids.map(id => ({ genre: uri(id), node: uri(id), nodeLabel: term(labels[id]),
      parent: uri('Q' + (Number(id.slice(1)) + 1)), parentLabel: term(labels['Q' + (Number(id.slice(1)) + 1)] ?? 'unseen category') })));
  } };
  const resolved = await resolveWikidataGenreGraph(['Q10'], graphClient);
  assert.deepEqual(calls, [['Q10'], ['Q11'], ['Q12'], ['Q13']]); assert.equal(resolved.queriedNodes, 4); assert.equal(resolved.observedNodes, 5);
  assert.equal(resolved.graph.labels.Q14, 'rock music'); assert.equal(resolved.graph.labels.Q15, undefined);
  assert.deepEqual(classifyWikidataGenres([{ qid: 'Q10', label: 'indie rock' }], resolved.graph).genres, ['Rock']);
  calls.length = 0;
  const enriched = await enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], { client: { async query(query) {
    return query.includes('SELECT DISTINCT ?genre ?node') ? graphClient.query(query) : result(query, [artistRow()]);
  } } });
  assert.equal(enriched.evidence[0].queryEvidence.length, 5, 'artist plus all four real graph lookups');
  assert.equal(enriched.providerCoverage.genreBatchesQueried, 4);
});

test('direct-parent graph suppresses cycles, chunks 25 nodes and canonicalizes duplicate observed edges', async () => {
  const batches: string[][] = [];
  const cycle: WikidataQueryClient = { async query(query) {
    const ids = [...query.matchAll(/wd:(Q[1-9][0-9]*)\b/g)].map(match => match[1]); batches.push(ids);
    const rows = ids.flatMap(id => { const row = { genre: uri(id), node: uri(id), nodeLabel: term('source label'),
      parent: uri(id === 'Q1' ? 'Q2' : 'Q1'), parentLabel: term('source label') }; return [row, row]; });
    return result(query, rows);
  } };
  const resolved = await resolveWikidataGenreGraph(['Q1'], cycle);
  assert.deepEqual(batches, [['Q1'], ['Q2']]); assert.deepEqual(resolved.graph.edges, [{ child: 'Q1', parent: 'Q2' }, { child: 'Q2', parent: 'Q1' }]);
  const sizes: number[] = [];
  await resolveWikidataGenreGraph(Array.from({ length: 26 }, (_, n) => 'Q' + (n + 1)), { async query(query) {
    sizes.push([...query.matchAll(/wd:Q[1-9][0-9]*\b/g)].length); return result(query, []);
  } });
  assert.deepEqual(sizes, [25, 1]);
});

test('direct-parent graph fails closed on node/edge bounds and rows outside the valued node batch', async () => {
  const branching: WikidataQueryClient = { async query(query) { return result(query, [
    { genre: uri('Q1'), node: uri('Q1'), parent: uri('Q2') }, { genre: uri('Q1'), node: uri('Q1'), parent: uri('Q3') }
  ]); } };
  await assert.rejects(resolveWikidataGenreGraph(['Q1'], branching, { maxNodes: 2 }), /Oversized/);
  await assert.rejects(resolveWikidataGenreGraph(['Q1'], branching, { maxEdges: 1 }), /edges/);
  await assert.rejects(resolveWikidataGenreGraph(['Q1'], { async query(query) { return result(query, [{ genre: uri('Q1'), node: uri('Q2') }]); } }), /Unexpected direct/);
  await assert.rejects(resolveWikidataGenreGraph(['Q1'], branching, { maxNodes: 40_001 }), /bounded/);
});

test('zero new artist budget still queries real missing genre graph, respecting provider cooldown', async () => {
  let graphCalls = 0, queryCalls = 0;
  const api: WikidataQueryClient = {
    async lookup(query) { return { ...result(query, [artistRow()]), cached: true }; },
    async query(query) {
      queryCalls++; assert.ok(query.includes('SELECT DISTINCT ?genre ?node'));
      graphCalls++; throw new WikidataCooldownError('2026-12-29T01:00:00.000Z', 'http', 429);
    }
  };
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Example Artist', title: 'Song' }], { client: api, maxNetworkArtistBatches: 0 }), WikidataCooldownError);
  assert.equal(graphCalls, 1); assert.equal(queryCalls, 1);
});

test('validated empty artist cache is observed unknown, while cache misses remain unobserved', async () => {
  const catalog = Array.from({ length: 26 }, (_, n) => ({ artist: 'Artist ' + String(n).padStart(2, '0'), title: 'Song' })); let lookups = 0;
  const api: WikidataQueryClient = { async query() { throw Error('no HTTP allowed'); }, async lookup(query) {
    lookups++; if (lookups > 1) throw new WikidataCacheMiss(); return { ...result(query, []), cached: true };
  } };
  const output = await enrichWikidataCatalog(catalog, { client: api, maxNetworkArtistBatches: 0 });
  assert.equal(output.counts.observedArtists, 25); assert.equal(output.counts.observedUnknownArtists, 25);
  assert.equal(output.counts.unobservedArtists, 1); assert.equal(output.counts.unknownArtists, 26);
  assert.deepEqual(output.credits, []); assert.equal(output.providerCoverage.genreEntitiesQueried, 0);
  for (const value of [-1, 0, 1601, NaN]) await assert.rejects(enrichWikidataCatalog(catalog, { client: api, maxArtistBatches: value }), /budget/);
});

test('default cache TTL refreshes at 30 days and custom TTL is bounded to one hour through 90 days', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-ttl-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  const day = 86_400_000; let now = Date.parse('2026-12-29T00:00:00Z'), calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return network([]); };
  const options = { cacheDirectory, fetch: fetcher, now: () => now, sleep: async (ms: number) => { now += ms; } };
  const query = wikidataArtistQuery(['A']);
  await createWikidataQueryClient(options).query(query);
  now += 30 * day - 1;
  assert.equal((await createWikidataQueryClient(options).query(query)).cached, true); assert.equal(calls, 1);
  now++;
  assert.equal((await createWikidataQueryClient(options).query(query)).cached, false); assert.equal(calls, 2);
  for (const cacheTtlMs of [0, 3_599_999, 90 * day + 1, Infinity, NaN])
    assert.throws(() => createWikidataQueryClient({ ...options, cacheTtlMs }), /Invalid Wikidata request limits/);
  assert.equal((await createWikidataQueryClient({ ...options, cacheTtlMs: 90 * day }).query(query)).cached, true);
  now += 3_600_000;
  assert.equal((await createWikidataQueryClient({ ...options, cacheTtlMs: 3_600_000 }).query(query)).cached, false); assert.equal(calls, 3);
});

test('a forward-dated observedAt cache is refetched rather than served indefinitely', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-future-cache-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return network([]); };
  const options = { cacheDirectory, fetch: fetcher, now: () => now, sleep: async (ms: number) => { now += ms; } };
  const query = wikidataArtistQuery(['A']); await createWikidataQueryClient(options).query(query);
  const name = (await readdir(cacheDirectory)).find(value => /^[0-9a-f]{64}\.json$/.test(value))!;
  const file = join(cacheDirectory, name), cached = JSON.parse(await readFile(file, 'utf8'));
  cached.observedAt = '2099-01-01T00:00:00.000Z'; await writeFile(file, JSON.stringify(cached));
  const fresh = await createWikidataQueryClient(options).query(query);
  assert.equal(fresh.cached, false); assert.equal(calls, 2); assert.equal(fresh.observedAt, new Date(now).toISOString());
  assert.equal((await createWikidataQueryClient(options).query(query)).cached, true);
});

test('expired cache never bypasses an active Retry-After cooldown', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-expired-cooldown-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return calls === 1 ? network([]) : new Response('', { status: 429, headers: { 'retry-after': '7200' } }); };
  const options = { cacheDirectory, fetch: fetcher, cacheTtlMs: 3_600_000, now: () => now, sleep: async (ms: number) => { now += ms; } };
  const a = wikidataArtistQuery(['A']); await createWikidataQueryClient(options).query(a);
  await assert.rejects(createWikidataQueryClient(options).query(wikidataArtistQuery(['B'])), WikidataCooldownError);
  now += 3_600_000;
  await assert.rejects(createWikidataQueryClient(options).query(a), WikidataCooldownError); assert.equal(calls, 2);
});

test('POSIX private-cache mode checks remain active outside Windows', { skip: process.platform === 'win32' }, async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-mode-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  const fetcher: typeof fetch = async () => network([]), query = wikidataArtistQuery(['A']);
  const api = createWikidataQueryClient({ cacheDirectory, fetch: fetcher }); await api.query(query);
  const filename = (await readdir(cacheDirectory)).find(name => /^[0-9a-f]{64}\.json$/.test(name))!;
  await chmod(join(cacheDirectory, filename), 0o644); await assert.rejects(api.query(query), /Invalid Wikidata cache file/);
  await chmod(cacheDirectory, 0o755); await assert.rejects(createWikidataQueryClient({ cacheDirectory, fetch: fetcher }).query(query), /owned private directory/);
});

test('concurrent query callers have one in-flight request and at least one second between starts', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-rate-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), active = 0, maximum = 0; const starts: number[] = [];
  const fetcher: typeof fetch = async () => { starts.push(now); active++; maximum = Math.max(maximum, active); await Promise.resolve(); active--; return network([artistRow()]); };
  const api = createWikidataQueryClient({ cacheDirectory, fetch: fetcher, now: () => now, sleep: async ms => { now += ms; } });
  await Promise.all([api.query(wikidataArtistQuery(['A'])), api.query(wikidataArtistQuery(['B']))]);
  assert.equal(maximum, 1); assert.ok(starts[1] - starts[0] >= 1_000);
});

test('429 Retry-After persists across clients and cached responses still remain usable', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-cooldown-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return calls === 1 ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : network([]); };
  const options = { cacheDirectory, fetch: fetcher, now: () => now, sleep: async (ms: number) => { now += ms; } };
  await assert.rejects(createWikidataQueryClient(options).query(wikidataArtistQuery(['A'])), WikidataCooldownError);
  now += 119_000;
  await assert.rejects(createWikidataQueryClient(options).query(wikidataArtistQuery(['B'])), WikidataCooldownError); assert.equal(calls, 1);
  now += 1_000; await createWikidataQueryClient(options).query(wikidataArtistQuery(['B'])); assert.equal(calls, 2);
});

test('separate clients share one request lane and cached successes bypass a later cooldown', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-shared-lane-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), calls = 0; const starts: number[] = [];
  const fetcher: typeof fetch = async () => { calls++; starts.push(now); return calls === 2 ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : network([]); };
  const options = { cacheDirectory, fetch: fetcher, now: () => now, sleep: async (ms: number) => { now += ms; } };
  const a = wikidataArtistQuery(['A']), b = wikidataArtistQuery(['B']);
  await createWikidataQueryClient(options).query(a);
  await assert.rejects(createWikidataQueryClient(options).query(b), WikidataCooldownError);
  assert.ok(starts[1] - starts[0] >= 1_000);
  assert.equal((await createWikidataQueryClient(options).query(a)).cached, true); assert.equal(calls, 2);
  await assert.rejects(createWikidataQueryClient({ ...options, cacheDirectory: join(cacheDirectory, 'other-cache') }).query(b), WikidataCooldownError);
  assert.equal(calls, 2);
});

test('bad responses, oversized bodies and unexpected URI hosts fail closed without transient retries', async t => {
  for (const kind of ['oversize', 'invalid-json', 'foreign-uri', 'partial']) {
    const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-bounds-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
    const fetcher: typeof fetch = async () => kind === 'oversize' ? new Response('', { headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024 + 1) } }) :
      kind === 'invalid-json' ? new Response('invalid', { headers: { 'content-type': 'application/json' } }) :
        kind === 'partial' ? new Response(JSON.stringify(payload([])), { status: 206, headers: { 'content-type': 'application/json' } }) : network([artistRow({ artist: { type: 'uri', value: 'http://127.0.0.1/private' } })]);
    await assert.rejects(createWikidataQueryClient({ cacheDirectory, fetch: fetcher }).query(wikidataArtistQuery(['A'])), WikidataQueryError);
    assert.equal((await readdir(cacheDirectory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).length, 0);
  }
});

test('cache corruption is rejected without requesting a replacement', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-tamper-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let calls = 0; const fetcher: typeof fetch = async () => { calls++; return network([artistRow()]); };
  const api = createWikidataQueryClient({ cacheDirectory, fetch: fetcher }); const query = wikidataArtistQuery(['A']); await api.query(query);
  const filename = (await readdir(cacheDirectory)).find(name => /^[0-9a-f]{64}\.json$/.test(name))!;
  const value = JSON.parse(await readFile(join(cacheDirectory, filename), 'utf8')); value.responseSha256 = '0'.repeat(64); await writeFile(join(cacheDirectory, filename), JSON.stringify(value));
  await assert.rejects(api.query(query), /cache failed/); assert.equal(calls, 1);
});

test('network timeout aborts and becomes a resumable failure cooldown', async t => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-timeout-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  const fetcher: typeof fetch = async (_input, options) => new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  await assert.rejects(createWikidataQueryClient({ cacheDirectory, fetch: fetcher, timeoutMs: 5 }).query(wikidataArtistQuery(['A'])),
    error => error instanceof WikidataCooldownError && error.reason === 'timeout');
});

test('503 has safe transient HTTP metadata while 403 fails closed as permanent HTTP', async t => {
  for (const status of [503, 403]) {
    const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-http-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
    const fetcher: typeof fetch = async () => new Response('private provider diagnostic', { status });
    await assert.rejects(createWikidataQueryClient({ cacheDirectory, fetch: fetcher }).query(wikidataArtistQuery(['A'])), error =>
      (error instanceof WikidataCooldownError || error instanceof WikidataQueryError) &&
      (status === 503 ? error instanceof WikidataCooldownError : error instanceof WikidataQueryError) &&
      error.reason === 'http' && error.status === status && !error.message.includes('private'));
  }
});

async function stableArtistFixture(t: { after(fn: () => Promise<unknown>): void }) {
  const cacheDirectory = await mkdtemp(join(tmpdir(), 'wikidata-stable-fixture-')); t.after(() => rm(cacheDirectory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-29T00:00:00Z'), artistCalls = 0;
  const state = { genre: 'rock music', genreQid: 'Q10', artistQid: 'Q1' };
  const fetcher: typeof fetch = async input => {
    const query = new URL(String(input)).searchParams.get('query')!;
    if (query.includes('SELECT DISTINCT ?genre ?node')) {
      const ids = [...query.matchAll(/wd:(Q[1-9][0-9]*)\b/g)].map(match => match[1]);
      return network(ids.map(id => ({ genre: uri(id), node: uri(id), nodeLabel: term(state.genre) })));
    }
    artistCalls++;
    const names = [...query.matchAll(/("(?:[^"\\]|\\.)*")@en/g)].map(match => JSON.parse(match[1]) as string);
    const rows = names.flatMap(name => name === 'No Match' ? [] : [artistRow({ requested: term(name), artist: uri(state.artistQid),
      mbid: { type: 'literal', value: name === 'Broken' ? 'malformed-source-p434' : mbid }, genre: uri(state.genreQid), genreLabel: term(state.genre) })]);
    return new Response(JSON.stringify({ head: { vars: ['requested', 'artist', 'artistLabel', 'mbid', 'genre', 'genreLabel'] }, results: { bindings: rows } }),
      { headers: { 'content-type': 'application/sparql-results+json' } });
  };
  return { cacheDirectory, state, calls: () => artistCalls, advance: (ms: number) => { now += ms; },
    client: () => createWikidataQueryClient({ cacheDirectory, fetch: fetcher, now: () => now, sleep: async ms => { now += ms; }, cacheTtlMs: 3_600_000 }) };
}

test('stable artist observations survive insertion, reordering, removal and reintroduction without losing fresh tags', async t => {
  const fixture = await stableArtistFixture(t);
  const catalog = Array.from({ length: 51 }, (_, n) => ({ artist: 'Artist ' + String(n).padStart(2, '0'), title: 'Song' }));
  const initial = await enrichWikidataCatalog(catalog, { client: fixture.client() });
  assert.equal(initial.credits.length, 51); assert.equal(fixture.calls(), 3);
  const originalDates = new Map(initial.artistReferences.map(row => [row.artistKey, row.observedAt]));
  fixture.advance(300_000);
  const inserted = { artist: 'A New Initial Artist', title: 'New Song' };
  const after = await enrichWikidataCatalog([inserted, ...catalog].reverse(), { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(after.credits.length, 51); assert.equal(fixture.calls(), 3);
  assert.deepEqual(after.unobservedArtistKeys, [wikidataArtistKey(inserted.artist)]);
  assert.deepEqual(after.unobservedCreditKeys, [songCreditKey(inserted)]);
  for (const row of after.artistReferences) assert.equal(row.observedAt, originalDates.get(row.artistKey), 'reading never renews observation TTL');
  const removed = await enrichWikidataCatalog(catalog.slice(1).reverse(), { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(removed.credits.length, 50);
  const reintroduced = await enrichWikidataCatalog(catalog, { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(reintroduced.credits.length, 51); assert.equal(fixture.calls(), 3);
  const caughtUp = await enrichWikidataCatalog([inserted, ...catalog], { client: fixture.client(), maxNetworkArtistBatches: 1 });
  assert.equal(caughtUp.credits.length, 52); assert.equal(fixture.calls(), 4); assert.equal(caughtUp.providerCoverage.mode, 'complete');
});

test('stable valid-empty and quarantined artist observations remain observed across membership changes, then expire', async t => {
  const fixture = await stableArtistFixture(t), catalog = ['Good', 'No Match', 'Broken'].map(artist => ({ artist, title: 'Song' }));
  const initial = await enrichWikidataCatalog(catalog, { client: fixture.client() });
  assert.equal(initial.credits.length, 1); assert.equal(initial.counts.quarantinedArtists, 1);
  const changed = await enrichWikidataCatalog([{ artist: 'A New', title: 'Song' }, ...catalog].reverse(), { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(changed.counts.observedArtists, 3); assert.equal(changed.counts.quarantinedArtists, 1);
  assert.deepEqual(changed.unobservedArtistKeys, ['a new']); assert.equal(fixture.calls(), 1);
  fixture.advance(3_700_000);
  const expired = await enrichWikidataCatalog(catalog, { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(expired.counts.observedArtists, 0); assert.equal(expired.credits.length, 0);
  assert.deepEqual(expired.unobservedArtistKeys, ['broken', 'good', 'no match']);
  fixture.state.artistQid = 'Q2'; fixture.state.genre = 'jazz'; fixture.state.genreQid = 'Q11';
  const refreshed = await enrichWikidataCatalog(catalog, { client: fixture.client(), maxNetworkArtistBatches: 1 });
  assert.equal(refreshed.counts.observedArtists, 3); assert.deepEqual(refreshed.credits[0].genres, ['Jazz']);
  assert.equal(refreshed.artistReferences[0].qid, 'Q2'); assert.equal(fixture.calls(), 2);
});

test('legacy validated query cache bootstraps stable positive, empty and quarantine observations without network', async t => {
  const fixture = await stableArtistFixture(t), names = ['Good', 'No Match', 'Broken'];
  await fixture.client().query(wikidataArtistQuery(names));
  const bootstrapped = await enrichWikidataCatalog(names.map(artist => ({ artist, title: 'Song' })), { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(fixture.calls(), 1); assert.equal(bootstrapped.counts.observedArtists, 3);
  assert.equal(bootstrapped.counts.quarantinedArtists, 1); assert.equal(bootstrapped.credits.length, 1);
  const changed = await enrichWikidataCatalog([{ artist: 'A New', title: 'Song' }, ...names.map(artist => ({ artist, title: 'Song' }))], { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(changed.counts.observedArtists, 3); assert.equal(changed.credits.length, 1); assert.equal(fixture.calls(), 1);
});

test('legacy groups with changed membership preserve actual positives without inventing missing-name negatives', async t => {
  const fixture = await stableArtistFixture(t);
  await fixture.client().query(wikidataArtistQuery(['Good', 'No Match']));
  const changed = await enrichWikidataCatalog(['A New', 'Good', 'No Match'].map(artist => ({ artist, title: 'Song' })), { client: fixture.client(), maxNetworkArtistBatches: 0 });
  assert.equal(changed.credits.length, 1); assert.equal(changed.counts.observedArtists, 1);
  assert.deepEqual(changed.unobservedArtistKeys, ['a new', 'no match']); assert.equal(fixture.calls(), 1);
});

test('conflicting same-date legacy artist identities and self-consistent changed stable rows fail closed', async t => {
  const fixture = await stableArtistFixture(t), client = fixture.client();
  const first = await client.query(wikidataArtistQuery(['Good', 'Old Cohort']));
  fixture.state.artistQid = 'Q2';
  const second = await client.query(wikidataArtistQuery(['Good', 'New Cohort']));
  const file = join(fixture.cacheDirectory, second.querySha256 + '.json'), conflicting = JSON.parse(await readFile(file, 'utf8'));
  conflicting.observedAt = first.observedAt; await writeFile(file, JSON.stringify(conflicting));
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Good', title: 'Song' }], { client: fixture.client(), maxNetworkArtistBatches: 0 }), /Conflicting legacy/);
  const clean = await stableArtistFixture(t);
  await enrichWikidataCatalog([{ artist: 'Good', title: 'Song' }], { client: clean.client() });
  const artistFile = join(clean.cacheDirectory, 'artists-v1', createHash('sha256').update('good').digest('hex') + '.json');
  const value = JSON.parse(await readFile(artistFile, 'utf8')); value.rows[0].artist.value = 'http://www.wikidata.org/entity/Q999';
  value.rowsSha256 = createHash('sha256').update(JSON.stringify(value.rows)).digest('hex'); await writeFile(artistFile, JSON.stringify(value));
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Good', title: 'Song' }], { client: clean.client(), maxNetworkArtistBatches: 0 }), /original query evidence/);
});

test('stable empty observations bind the requested artist to the original query membership', async t => {
  const fixture = await stableArtistFixture(t);
  await enrichWikidataCatalog([{ artist: 'No Match', title: 'Song' }], { client: fixture.client() });
  const source = join(fixture.cacheDirectory, 'artists-v1', createHash('sha256').update('no match').digest('hex') + '.json');
  const value = JSON.parse(await readFile(source, 'utf8')); assert.deepEqual(value.requestedArtists, ['No Match']);
  value.artist = 'Other Artist'; value.artistKey = 'other artist';
  const target = join(fixture.cacheDirectory, 'artists-v1', createHash('sha256').update('other artist').digest('hex') + '.json');
  await writeFile(target, JSON.stringify(value), { mode: 0o600 });
  await assert.rejects(enrichWikidataCatalog([{ artist: 'Other Artist', title: 'Song' }], { client: fixture.client(), maxNetworkArtistBatches: 0 }), /query membership/);
});

test('default 60 new artist batches makes monotonic progress across a catalog insertion', async t => {
  const fixture = await stableArtistFixture(t), catalog = Array.from({ length: 1501 }, (_, n) => ({ artist: 'Artist ' + String(n).padStart(4, '0'), title: 'Song' }));
  const first = await enrichWikidataCatalog(catalog, { client: fixture.client() });
  assert.equal(first.credits.length, 1500); assert.equal(first.providerCoverage.networkArtistBatches, 60); assert.equal(fixture.calls(), 60);
  const added = { artist: 'A Before All Existing Artists', title: 'Song' };
  const next = await enrichWikidataCatalog([added, ...catalog].reverse(), { client: fixture.client() });
  assert.equal(next.credits.length, 1502); assert.equal(next.providerCoverage.networkArtistBatches, 1); assert.equal(fixture.calls(), 61);
  assert.equal(next.providerCoverage.mode, 'complete'); assert.deepEqual(next.unobservedArtistKeys, []);
});
