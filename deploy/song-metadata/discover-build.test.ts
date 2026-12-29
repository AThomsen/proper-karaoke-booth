import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildEnrichedDiscover, mergePublicClassifications, type CurrentPublicCatalog } from './discover-build';
import { discoverCreditKey, type DiscoverProjectionInput, type ReviewedCreditClassification } from './discover-projection';
import type { WikidataCatalogResult } from './wikidata-catalog';
import type { DiscogsBulkResult } from './discogs-bulk';

const records = [{ youtubeId: 'abcdefghijk', artist: 'Fictional Artist', title: 'Fictional Song' },
  { youtubeId: 'bcdefghijkl', artist: 'Unknown Artist', title: 'Unknown Song' }];
const reviewed: DiscoverProjectionInput = { revision: '1', catalog: [], bindings: [], facts: [], popularity: [] };
function catalog(): CurrentPublicCatalog {
  const data = { catalogRevision: '37', records };
  return { version: 1, source: 'karaoke-nerds-public-projection', ...data,
    sourceDataSha256: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
}
function wikidata(credit?: Partial<ReviewedCreditClassification>): WikidataCatalogResult {
  return { version: 1, source: 'wikidata', decision: 'candidate', licence: 'CC0-1.0', credits: [{
    creditKey: discoverCreditKey(records[0]), genres: ['Rock'], styles: ['Indie rock'], moods: [], metadataEvidence: {
      genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] },
      styles: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] },
    }, ...credit }] } as WikidataCatalogResult;
}
test('complete publication keeps unknowns and truthful artist evidence without an identity promotion', () => {
  const output = buildEnrichedDiscover({ catalog: catalog(), reviewed, wikidata: wikidata(), generatedAt: '2026-12-29T00:00:00.000Z' });
  assert.deepEqual(output.manifest.coverage, { songs: 2, recordings: 2, genres: 1, styles: 1, moods: 0, unclassified: 1 });
  const tagged = output.parts.flatMap(part => part.snapshot.songs).find(song => song.title === 'Fictional Song')!;
  assert.deepEqual(tagged.metadataEvidence?.genres, { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] });
  assert.match(tagged.id, /^catalog-credit:/);
  assert.deepEqual(reviewed.bindings, []);
});
test('changed source bytes and non-public classifications fail closed', () => {
  const changed = catalog(); changed.records = [...changed.records, { ...records[0], youtubeId: 'cdefghijklm' }];
  assert.throws(() => buildEnrichedDiscover({ catalog: changed, reviewed, generatedAt: '2026-12-29T00:00:00.000Z' }), /pin/);
  assert.throws(() => mergePublicClassifications(records, { wikidata: wikidata({ creditKey: '["private song","private artist"]' }) }), /source policy/);
});
test('artist evidence cannot invent moods or mislabel missing provenance', () => {
  assert.throws(() => mergePublicClassifications(records, { wikidata: wikidata({ moods: ['Happy'] }) }), /source policy/);
  assert.throws(() => mergePublicClassifications(records, { wikidata: wikidata({ metadataEvidence: { genres: { source: 'discogs', basis: 'release-context', ids: ['1'] } } }) }), /source policy/);
});
test('positive recording mood estimates keep separate source evidence', () => {
  const result = mergePublicClassifications(records, { wikidata: wikidata(), acousticbrainz: { version: 1, source: 'acousticbrainz',
    decision: 'candidate', licence: 'CC0-1.0', catalogRevision: '37', catalogSourceDataSha256: catalog().sourceDataSha256, credits: [{ creditKey: discoverCreditKey(records[0]),
      genres: [], styles: [], moods: ['Happy'], metadataEvidence: { moods: { basis: 'model-estimate', source: 'acousticbrainz',
        ids: ['00000000-0000-4000-8000-000000000001'] } } }] } });
  assert.deepEqual(result.credits[0].moods, ['Happy']);
  assert.equal(result.credits[0].metadataEvidence?.genres?.basis, 'artist-fallback');
  assert.equal(result.credits[0].metadataEvidence?.moods?.basis, 'model-estimate');
});
test('classification precedence is per field and rejects a stale current-catalog mood input', () => {
  const creditKey = discoverCreditKey(records[0]);
  const wd = wikidata({ metadataEvidence: { genres: { basis: 'reviewed', source: 'wikidata', ids: ['Q123'] },
    styles: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] } } });
  const discogs = { version: 1, source: 'discogs-bulk', scope: 'release-context', decision: 'candidate',
    provenance: { licence: 'CC0-1.0', sha256: 'a'.repeat(64) }, candidates: [{ ...records[0],
      scope: 'release-context', decision: 'candidate', genres: ['Release genre'], styles: ['Release style'],
      support: [{ releaseId: '123', artistCredit: records[0].artist, trackTitle: records[0].title, genres: ['Release genre'], styles: ['Release style'] }] }] } as unknown as DiscogsBulkResult;
  const result = mergePublicClassifications(records, { wikidata: wd, discogs });
  assert.equal(result.credits[0].creditKey, creditKey);
  assert.deepEqual(result.credits[0].genres, ['Rock']);
  assert.deepEqual(result.credits[0].styles, ['Release style']);
  assert.equal(result.credits[0].metadataEvidence?.styles?.basis, 'release-context');
  assert.throws(() => buildEnrichedDiscover({ catalog: catalog(), reviewed, generatedAt: '2026-12-29T00:00:00.000Z', acousticbrainz: {
    version: 1, source: 'acousticbrainz', decision: 'candidate', licence: 'CC0-1.0', catalogRevision: '36', catalogSourceDataSha256: catalog().sourceDataSha256, credits: [] } }), /different current catalog/);
});
test('each Discogs field cites only releases that actually contain that field', () => {
  const support = Array.from({ length: 5 }, (_, i) => ({ releaseId: String(i + 1), artistCredit: records[0].artist,
    trackTitle: records[0].title, genres: i < 4 ? ['Rock'] : [], styles: i === 4 ? ['Pop Rock'] : [] }));
  const result = mergePublicClassifications(records, { discogs: { version: 1, source: 'discogs-bulk', scope: 'release-context', decision: 'candidate',
    provenance: { licence: 'CC0-1.0', sha256: 'a'.repeat(64) }, candidates: [{ ...records[0], scope: 'release-context', decision: 'candidate',
      genres: ['Rock'], styles: ['Pop Rock'], support }] } as unknown as DiscogsBulkResult });
  assert.deepEqual(result.credits[0].metadataEvidence?.genres?.ids, ['1', '2', '3', '4']);
  assert.deepEqual(result.credits[0].metadataEvidence?.styles?.ids, ['5']);
});
test('wrong mood source hash and legacy/timed frozen rights fail closed', () => {
  const args = { catalog: catalog(), reviewed, generatedAt: '2026-12-29T00:00:00.000Z' };
  assert.throws(() => buildEnrichedDiscover({ ...args, acousticbrainz: { version: 1, source: 'acousticbrainz', decision: 'candidate',
    licence: 'CC0-1.0', catalogRevision: '37', catalogSourceDataSha256: 'a'.repeat(64), credits: [] } }), /different current catalog/);
  for (const rights of [{}, { rightsUntil: '2099-12-31T00:00:00.000Z' }, { rightsUntil: '2000-01-01T00:00:00.000Z' }])
    assert.throws(() => buildEnrichedDiscover({ ...args, reviewed: { ...reviewed,
      facts: [{ objectId: '1', field: 'genre', value: '"Rock"', ...rights }] } }), /perpetual rights/);
  assert.equal(buildEnrichedDiscover({ ...args, reviewed: { ...reviewed,
    facts: [{ objectId: '1', field: 'genre', value: '"Rock"', rightsUntil: null }] } }).manifest.coverage.recordings, 2);
});

test('a valid dated Discogs credit removed from the public catalog is skipped without freezing current publication', () => {
  const candidate = { artist: 'Removed Fictional Artist', title: 'Removed Fictional Song', scope: 'release-context', decision: 'candidate',
    genres: ['Rock'], styles: [], support: [{ releaseId: '123', artistCredit: 'Removed Fictional Artist', trackTitle: 'Removed Fictional Song', genres: ['Rock'], styles: [] }] };
  const discogs = { version: 1, source: 'discogs-bulk', scope: 'release-context', decision: 'candidate',
    provenance: { licence: 'CC0-1.0', sha256: 'a'.repeat(64), catalogRevision: '36' }, candidates: [candidate] } as unknown as DiscogsBulkResult;
  const result = buildEnrichedDiscover({ catalog: catalog(), reviewed, discogs, generatedAt: '2026-12-29T00:00:00.000Z' });
  assert.equal(result.classifications.discogsSkippedCredits, 1); assert.equal(result.classifications.discogsCredits, 0);
  assert.equal(result.manifest.coverage.recordings, 2); assert.equal(result.manifest.coverage.genres, 0);
  for (const invalid of [{ ...candidate, genres: ['bad\u0000label'] }, { ...candidate, support: [] },
    { ...candidate, artist: '' }, { ...candidate, support: [{ ...candidate.support[0], artistCredit: 'Wrong Artist' }] }])
    assert.throws(() => mergePublicClassifications(records, { discogs: { ...discogs, candidates: [invalid] } as unknown as DiscogsBulkResult }), /Discogs|source policy/);
  assert.throws(() => mergePublicClassifications(records, { discogs: { ...discogs, candidates: [candidate, candidate] } as unknown as DiscogsBulkResult }), /ambiguous/);
});
