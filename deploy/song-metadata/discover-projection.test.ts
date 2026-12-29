import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DISCOVER_MAX_BYTES, parseDiscoverSnapshot } from '../../src/domain/discover';
import { discoverProjection, readDiscoverInput } from './export-discover';
import { discoverCreditKey, fullDiscoverProjection, reviewedDiscoverProjection, withCurrentDiscoverCatalog,
  validDiscoverEvidence, type CatalogVersion, type DiscoverBinding, type DiscoverFact, type DiscoverProjectionInput, type ExportDiscoverSnapshot } from './discover-projection';
import { createDiscoverPublication, DISCOVER_PART_MAX_BYTES, DISCOVER_PUBLICATION_MAX_RECORDS } from './discover-shards';

const generatedAt = '2026-12-29T10:20:30.000Z';
const video = (id: number) => id.toString(36).padStart(11, '0');
const row = (id: number, title = 'Fictional Song', artist = 'Fictional Artist'): CatalogVersion => ({
  youtubeId: video(id), videoEntityId: String(id + 10000), title, artist, brandCode: 'QA',
});
const input = (catalog: CatalogVersion[], bindings: DiscoverBinding[] = [], facts: DiscoverFact[] = []): DiscoverProjectionInput =>
  ({ revision: '37', catalog, bindings, facts, popularity: [] });
const work = (catalog: CatalogVersion, objectId = '101', externalId = 'Q1'): DiscoverBinding => ({
  ...catalog, videoEntityId: catalog.videoEntityId!, kind: 'work', objectId, namespace: 'wikidata', externalId,
});
const fact = (objectId: string, field: string, value: unknown, source = 'wikidata'): DiscoverFact =>
  ({ objectId, field, value: JSON.stringify(value), source });
const ids = (snapshot: ExportDiscoverSnapshot) => snapshot.songs.flatMap(song => song.recordings.map(recording => recording.youtubeId)).sort();

function checkParts(publication: ReturnType<typeof createDiscoverPublication>) {
  const all = new Set<string>();
  for (const part of publication.parts) {
    assert.ok(part.bytes <= DISCOVER_PART_MAX_BYTES);
    assert.equal(part.bytes, part.data.length);
    assert.equal(part.sha256, createHash('sha256').update(part.data).digest('hex'));
    assert.equal(part.file, 'discover-' + part.sha256 + '.json');
    const snapshot = parseDiscoverSnapshot(JSON.parse(part.data.toString('utf8')));
    assert.ok(snapshot);
    for (const recording of snapshot.songs.flatMap(song => song.recordings)) {
      assert.equal(all.has(recording.youtubeId), false);
      all.add(recording.youtubeId);
    }
  }
  assert.equal(all.size, publication.manifest.coverage.recordings);
}

test('full projection includes unlinked and ambiguous current credits without asserting a work', () => {
  const catalog = [row(1), row(2, '  FICTIONAL SONG ', 'Fictional Artist'), row(3, 'Different Song', '')];
  const data = input(catalog, [work(catalog[0]), work(catalog[0], '102', 'Q2')], [fact('101', 'genre', 'Unproven identity tag')]);
  const full = fullDiscoverProjection(data);
  assert.deepEqual(ids(full), catalog.map(row => row.youtubeId).sort());
  assert.equal(full.songs.length, 2);
  assert.ok(full.songs.every(song => /^catalog-credit:[a-f0-9]{64}$/.test(song.id)));
  assert.ok(full.songs.every(song => !song.genres.length && !song.styles.length && !song.moods.length));
  assert.equal(full.songs.find(song => song.recordings[0].youtubeId === video(3))?.artist, 'Unknown artist');
  assert.equal(reviewedDiscoverProjection(data).songs.length, 0);
});

test('current public revision can advance without inventing IDs or changing the evidence seed', () => {
  const old = input([row(1), row(2)], [work(row(1)), work(row(2), '102', 'Q2')], [fact('101', 'genre', 'Reviewed rock')]);
  old.revision = '16';
  const current: CatalogVersion[] = [{ youtubeId: video(1), title: 'Current public title', artist: 'Fictional Artist', brandCode: 'QA' },
    { youtubeId: video(3), title: 'New public recording', artist: 'Fictional Artist', brandCode: 'QA' }];
  const merged = withCurrentDiscoverCatalog(old, '37', current);
  assert.equal(old.revision, '16');
  assert.equal(merged.catalog[0].videoEntityId, row(1).videoEntityId);
  assert.equal(merged.catalog[1].videoEntityId, undefined);
  assert.equal(merged.bindings.length, 1);
  const full = fullDiscoverProjection(merged);
  assert.equal(full.catalogRevision, '37');
  assert.deepEqual(ids(full), [video(1), video(3)]);
  assert.equal(full.songs.find(song => song.id === 'wikidata:Q1')?.recordings[0].title, 'Current public title');
  assert.deepEqual(full.songs.find(song => song.id === 'wikidata:Q1')?.genres, ['Reviewed rock']);
});

test('version taxonomy and measurements partition arrangements and preserve reviewed precedence', () => {
  const catalog = [row(1), row(2), row(3)];
  const data = input(catalog, catalog.slice(0, 2).map(row => work(row)), [
    fact('101', 'genre', 'Rock'), fact('101', 'style', 'Shared style'),
    fact(catalog[1].videoEntityId!, 'genre', 'Arrangement jazz'), fact(catalog[1].videoEntityId!, 'mood', 'Calm', 'acousticbrainz'),
    fact(catalog[1].videoEntityId!, 'bpm', 83), fact(catalog[1].videoEntityId!, 'keys', [{ tonic: 'F', mode: 'minor' }]),
    fact(catalog[2].videoEntityId!, 'genre', 'Direct reviewed genre'),
  ]);
  const credits = [{ creditKey: discoverCreditKey(catalog[2]), genres: ['Release rock'], styles: ['Release style'], moods: [],
    metadataEvidence: { genres: { basis: 'release-context' as const, source: 'discogs' as const, ids: ['123'] },
      styles: { basis: 'artist-fallback' as const, source: 'wikidata' as const, ids: ['Q45'] } } }];
  const full = fullDiscoverProjection(data, credits);
  const first = full.songs.find(song => song.recordings.some(recording => recording.youtubeId === video(1)))!;
  const second = full.songs.find(song => song.recordings.some(recording => recording.youtubeId === video(2)))!;
  const third = full.songs.find(song => song.recordings.some(recording => recording.youtubeId === video(3)))!;
  assert.deepEqual(first.genres, ['Rock']);
  assert.deepEqual(first.moods, []);
  assert.equal(first.recordings[0].arrangementBpm, undefined);
  assert.deepEqual(second.genres, ['Arrangement jazz']);
  assert.deepEqual(second.styles, ['Shared style']);
  assert.deepEqual(second.moods, ['Calm']);
  assert.equal(second.recordings[0].arrangementBpm, 83);
  assert.deepEqual(second.recordings[0].arrangementKeys, ['F minor']);
  assert.deepEqual(second.metadataEvidence?.moods, { basis: 'model-estimate', source: 'acousticbrainz' });
  assert.ok(first.id.startsWith('projection-variant:'));
  assert.deepEqual(third.genres, ['Direct reviewed genre']);
  assert.deepEqual(third.styles, ['Release style']);
  assert.deepEqual(third.metadataEvidence?.genres, { basis: 'reviewed', source: 'wikidata' });
  assert.deepEqual(third.metadataEvidence?.styles, { basis: 'artist-fallback', source: 'wikidata', ids: ['Q45'] });
  assert.equal(third.originalBpm, undefined);
  // A credit-level classification never overrides an established identity's reviewed facts.
  assert.equal(full.songs.some(song => song.genres.includes('Release rock')), false);
  checkParts(createDiscoverPublication(full, reviewedDiscoverProjection(data), generatedAt));
});

test('conflicting original recordings do not leak one original measurement to all arrangements', () => {
  const catalog = [row(1), row(2)];
  const bindings: DiscoverBinding[] = catalog.map(row => work(row));
  bindings.push(...catalog.map((row, index): DiscoverBinding => ({ ...work(row), kind: 'original_recording',
    objectId: String(201 + index), namespace: 'musicbrainz', externalId: String(index) })));
  const full = fullDiscoverProjection(input(catalog, bindings, [fact('201', 'bpm', 100), fact('201', 'mood', 'One recording only')]));
  assert.equal(full.songs.length, 1);
  assert.equal(full.songs[0].originalBpm, undefined);
  assert.deepEqual(full.songs[0].moods, []);
});

test('a group over 100 versions is deterministically segmented with no dropped IDs', () => {
  const catalog = Array.from({ length: 205 }, (_, index) => row(index + 1));
  const full = fullDiscoverProjection(input(catalog));
  assert.deepEqual(full.songs.map(song => song.recordings.length), [100, 100, 5]);
  assert.ok(full.songs.every((song, index) => song.id.endsWith(':segment:' + String(index + 1).padStart(6, '0'))));
  assert.deepEqual(ids(full), catalog.map(row => row.youtubeId).sort());
  assert.deepEqual(full, fullDiscoverProjection(input([...catalog].reverse())));
  checkParts(createDiscoverPublication(full, undefined, generatedAt));
});

test('duplicate videos, contradictory entity identities and malformed credit evidence fail closed', () => {
  assert.throws(() => fullDiscoverProjection(input([row(1), row(1)])), /duplicate/);
  assert.throws(() => fullDiscoverProjection(input([row(1)], [work(row(1)), work(row(1), '101', 'Q2')])), /conflicting/);
  const credit = { creditKey: discoverCreditKey(row(1)), genres: ['Rock'], styles: [], moods: [] };
  assert.throws(() => fullDiscoverProjection(input([row(1)]), [credit, credit]), /duplicate/);
  assert.throws(() => fullDiscoverProjection(input([row(1)]), [{ ...credit, metadataEvidence: {
    genres: { basis: 'release-context', source: 'discogs', ids: ['private?token=abc'] },
  } }]), /Invalid/);
  assert.throws(() => fullDiscoverProjection(input([row(1)]), [{ ...credit, arrangementBpm: 120 } as typeof credit]), /Invalid/);
});

test('content-addressed shards preserve evidence, exact hashes and full legacy compatibility', () => {
  const full = fullDiscoverProjection(input([row(1), row(2, 'Another Song')]), [{ creditKey: discoverCreditKey(row(1)),
    genres: ['Rock'], styles: [], moods: ['Happy'], metadataEvidence: {
      genres: { basis: 'release-context', source: 'discogs', ids: ['123'] }, moods: { basis: 'model-estimate', source: 'acousticbrainz' },
    } }]);
  const publication = createDiscoverPublication(full, undefined, generatedAt);
  assert.equal(publication.legacy?.source, 'full');
  assert.ok(publication.legacy!.data.length < DISCOVER_MAX_BYTES);
  assert.equal(publication.manifest.coverage.recordings, 2);
  assert.deepEqual(publication.manifest.coverage, { songs: 2, recordings: 2, genres: 1, styles: 0, moods: 1, unclassified: 1 });
  const exported = JSON.parse(publication.parts[0].data.toString('utf8'));
  assert.equal(exported.songs.find((song: { genres: string[] }) => song.genres.length).metadataEvidence.genres.basis, 'release-context');
  checkParts(publication);
  const later = createDiscoverPublication({ ...full, songs: [...full.songs].reverse() }, undefined, '2026-12-30T10:20:30.000Z');
  assert.equal(later.manifest.metadataRevision, publication.manifest.metadataRevision);
  assert.deepEqual(later.parts.map(part => part.file), publication.parts.map(part => part.file));
});

test('canonical evidence serialization stays after popularity across old and new v1 parser order', () => {
  const full = fullDiscoverProjection(input([row(1)]));
  const { metadataEvidence: _ignored, ...base } = full.songs[0];
  const evidence = { genres: { basis: 'reviewed' as const, source: 'wikidata' as const, ids: ['Q45'] } };
  const popularity = { listens: 20, listeners: 10, observedAt: generatedAt };
  const before = { ...base, genres: ['Rock'], metadataEvidence: evidence, popularity };
  const after = { ...base, genres: ['Rock'], popularity, metadataEvidence: evidence };
  const first = createDiscoverPublication({ ...full, songs: [before] }, undefined, generatedAt);
  const second = createDiscoverPublication({ ...full, songs: [after] }, undefined, generatedAt);
  assert.deepEqual(first.parts[0].data, second.parts[0].data);
  const serialized = first.parts[0].data.toString('utf8');
  assert.ok(serialized.indexOf('"popularity"') < serialized.indexOf('"metadataEvidence"'));
});

test('large full catalogs shard within old part limits while keeping the reviewed legacy projection', () => {
  const catalog = Array.from({ length: 50001 }, (_, index) => row(index + 1, 'Fictional Song ' + index));
  const data = input(catalog, [work(catalog[0])], [fact('101', 'genre', 'Reviewed')]);
  const full = fullDiscoverProjection(data);
  const publication = createDiscoverPublication(full, reviewedDiscoverProjection(data), generatedAt);
  assert.equal(full.songs.length, 50001);
  assert.ok(publication.parts.length > 1);
  assert.equal(publication.legacy?.source, 'reviewed');
  assert.equal(publication.legacy?.snapshot.songs.length, 1);
  assert.equal(publication.manifest.coverage.recordings, 50001);
  checkParts(publication);
  const recordings = new Set(publication.parts.flatMap(part => part.snapshot.songs.flatMap(song => song.recordings.map(recording => recording.youtubeId))));
  assert.equal(recordings.size, catalog.length);
});

test('the old byte cap is independent of the song count and does not truncate a full catalog', () => {
  const catalog = Array.from({ length: 7000 }, (_, index) => row(index + 1,
    String(index).padStart(5, '0') + 'T'.repeat(495), 'A'.repeat(500)));
  const data = input(catalog);
  const publication = createDiscoverPublication(fullDiscoverProjection(data), reviewedDiscoverProjection(data), generatedAt);
  assert.ok(publication.parts.reduce((count, part) => count + part.bytes, 0) > DISCOVER_MAX_BYTES);
  assert.equal(publication.legacy?.source, 'reviewed');
  assert.equal(publication.manifest.coverage.recordings, 7000);
  checkParts(publication);
});

test('publication rejects cross-part duplicates, aggregate overflow and invalid clock headers', () => {
  const full = fullDiscoverProjection(input([row(1)]));
  assert.throws(() => createDiscoverPublication({ ...full, songs: [full.songs[0], { ...full.songs[0], id: 'different' }] }, undefined, generatedAt), /duplicate/);
  assert.throws(() => createDiscoverPublication({ ...full, songs: Array(DISCOVER_PUBLICATION_MAX_RECORDS + 1).fill(full.songs[0]) }, undefined, generatedAt), /aggregate/);
  assert.throws(() => createDiscoverPublication(full, undefined, '2026-02-30T00:00:00.000Z'), /header/);
  assert.throws(() => createDiscoverPublication(full, { ...full, catalogRevision: '16' }, generatedAt), /header/);
  const invalid = structuredClone(full);
  invalid.songs[0].metadataEvidence = { moods: { basis: 'reviewed', source: 'tpv' } };
  assert.throws(() => createDiscoverPublication(invalid, undefined, generatedAt), /Invalid/);
});

test('evidence identifiers and bases stay typed to their public provider', () => {
  const mbid = 'e1c1e70d-ba66-4f08-a26b-05fb748758b1';
  for (const evidence of [
    { genres: { basis: 'reviewed', source: 'tpv' } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['123'] } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['123456789012345678'] } },
    { genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q45'] } },
    { genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123456789012345678'] } },
    { moods: { basis: 'model-estimate', source: 'acousticbrainz', ids: [mbid] } },
  ]) assert.equal(validDiscoverEvidence(evidence), true);
  for (const evidence of [
    { genres: { basis: 'reviewed', source: 'tpv', ids: [] } },
    { genres: { basis: 'reviewed', source: 'tpv', ids: undefined } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['master:123'] } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['0123'] } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['https://discogs.com/release/123'] } },
    { genres: { basis: 'reviewed', source: 'wikidata', ids: ['123'] } },
    { genres: { basis: 'reviewed', source: 'wikidata', ids: ['Q0'] } },
    { genres: { basis: 'reviewed', source: 'wikidata', ids: ['Q1234567890123456789'] } },
    { genres: { basis: 'release-context', source: 'discogs', ids: ['1234567890123456789'] } },
    { moods: { basis: 'model-estimate', source: 'acousticbrainz', ids: [mbid.toUpperCase()] } },
    { moods: { basis: 'reviewed', source: 'acousticbrainz' } },
    { genres: { basis: 'model-estimate', source: 'discogs' } },
    { genres: { basis: 'release-context', source: 'wikidata' } },
    { genres: { basis: 'artist-fallback', source: 'tpv' } },
    { genres: { basis: 'reviewed', source: 'wikidata', ids: [] } },
  ]) assert.equal(validDiscoverEvidence(evidence), false);
});

test('accepted model facts remain estimates even when combined with another reviewed source', () => {
  const catalog = [row(1)];
  const full = fullDiscoverProjection(input(catalog, [work(catalog[0])], [
    fact('101', 'mood', 'Relaxed', 'acousticbrainz'), fact('101', 'mood', 'Warm', 'wikidata'),
  ]));
  assert.deepEqual(full.songs[0].moods, ['Relaxed', 'Warm']);
  assert.deepEqual(full.songs[0].metadataEvidence?.moods, { basis: 'model-estimate', source: 'acousticbrainz' });
  checkParts(createDiscoverPublication(full, undefined, generatedAt));
});

test('public artist fallback references use separate bounded v1 parts and affect metadata revision only', () => {
  const full = fullDiscoverProjection(input([row(1)]));
  const before = createDiscoverPublication(full, undefined, generatedAt);
  full.artistReferences = [{ artist: 'Fictional Artist', genres: ['Rock'], styles: ['Indie'], metadataEvidence: {
    genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q45'] },
    styles: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q45'] },
  } }];
  const after = createDiscoverPublication(full, undefined, generatedAt);
  assert.equal(after.parts.length, 2);
  assert.equal(after.parts[0].sha256, before.parts[0].sha256);
  assert.notEqual(after.manifest.metadataRevision, before.manifest.metadataRevision);
  assert.deepEqual(after.manifest.coverage, before.manifest.coverage);
  assert.equal(after.parts[1].snapshot.songs.length, 0);
  assert.equal(JSON.parse(after.parts[1].data.toString()).artistReferences[0].artist, 'Fictional Artist');
  checkParts(after);
  assert.ok(parseDiscoverSnapshot(JSON.parse(after.parts[1].data.toString())));
  assert.throws(() => createDiscoverPublication({ ...full, songs: [] }, undefined, generatedAt), /must contain songs and recordings/);
});

test('artist references reject duplicate normalized identities, moods and unlabelled estimates', () => {
  const reference = { artist: 'Fictional Artist', genres: ['Rock'], metadataEvidence: {
    genres: { basis: 'artist-fallback' as const, source: 'wikidata' as const, ids: ['Q45'] },
  } };
  const full = fullDiscoverProjection(input([row(1)]));
  assert.throws(() => createDiscoverPublication({ ...full, artistReferences: [reference, { ...reference, artist: 'FICTIONAL ARTIST' }] }, undefined, generatedAt), /duplicate artist/);
  assert.throws(() => createDiscoverPublication({ ...full, artistReferences: [{ ...reference, moods: ['Happy'] } as typeof reference] }, undefined, generatedAt), /Invalid public/);
  assert.throws(() => createDiscoverPublication({ ...full, artistReferences: [{ ...reference, metadataEvidence: {
    genres: { basis: 'reviewed', source: 'wikidata', ids: ['Q45'] },
  } }] }, undefined, generatedAt), /Invalid public/);
  assert.throws(() => createDiscoverPublication({ ...full, artistReferences: Array(100001).fill(reference) }, undefined, generatedAt), /artist-reference limit/);
  assert.throws(() => createDiscoverPublication({ ...full, artistReferences: [{ ...reference, metadataEvidence: {
    genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q1234567890123456789'] },
  } }] }, undefined, generatedAt), /Invalid public/);
});

test('read-only input query includes all current recordings and independently reviewed version taxonomy', async () => {
  const queries: string[] = [];
  const connection = {
    query: async (sql: string) => { queries.push(sql); return sql.startsWith('SELECT') ? [[{ revision: '16', run_id: '1' }]] : [[]]; },
    execute: async (sql: string) => { queries.push(sql); return [[]]; }, rollback: async () => {}, release: () => {}, destroy: () => {},
  };
  const result = await readDiscoverInput({ getConnection: async () => connection } as unknown as Parameters<typeof readDiscoverInput>[0]);
  assert.equal(result.revision, '16');
  assert.ok(queries[0].includes('READ ONLY'));
  const catalogQuery = queries.find(sql => sql.includes('AS videoEntityId') && !sql.includes('tpv_sm_relationship'))!;
  assert.ok(catalogQuery.includes('last_seen_run = ?'));
  const assertions = queries.find(sql => sql.includes('FROM tpv_sm_assertion'))!;
  assert.ok(assertions.includes("a.decision = 'accepted'"));
  assert.ok(assertions.includes("a.reuse_scope = 'publishable'"));
  assert.ok(assertions.includes('a.rights_until IS NULL'));
  assert.ok(assertions.includes('a.rights_until AS rightsUntil'));
  assert.equal(assertions.includes('rights_until > UTC_TIMESTAMP(3)'), false);
  assert.ok(assertions.includes("'keys','genre','style','mood'"));
  assert.ok(assertions.includes('SELECT 1 FROM tpv_sm_karaoke_nerds k WHERE k.entity_id = a.entity_id'));
  // The legacy public API still accepts the old call shape.
  assert.equal(discoverProjection('16', [], [], []).songs.length, 0);
});
