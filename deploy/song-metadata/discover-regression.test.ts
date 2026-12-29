import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNoUnobservedDiscoverRegression } from './discover-regression';
import { discoverCreditKey, type ExportDiscoverSnapshot } from './discover-projection';
const mbid = '00000000-0000-4000-8000-000000000001';
const track = { youtubeId: 'abcdefghijk', artist: 'Fictional Artist', title: 'Fictional Song' };
const before: ExportDiscoverSnapshot = { version: 1, catalogRevision: '37', songs: [{ id: 'fictional', ...track,
  genres: ['Rock'], styles: ['Indie rock'], moods: ['Happy'], recordings: [track], metadataEvidence: {
    genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] },
    styles: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q123'] },
    moods: { basis: 'model-estimate', source: 'acousticbrainz', ids: [mbid] } } }] };
const after: ExportDiscoverSnapshot = { ...before, catalogRevision: '38', songs: [{ ...before.songs[0], genres: [], styles: [], moods: [], metadataEvidence: undefined }] };
test('partial unobserved artist and exact recording scopes hold instead of copying old tags', () => {
  assert.throws(() => assertNoUnobservedDiscoverRegression([before], [after], { artistKeys: ['fictional artist'] }), /catch-up/);
  assert.throws(() => assertNoUnobservedDiscoverRegression([before], [after], { recordings: [{ creditKey: discoverCreditKey(track), mbid }] }), /catch-up/);
  assert.deepEqual(after.songs[0].genres, []); assert.deepEqual(after.songs[0].moods, []);
});
test('observed corrections, removed/recredited tracks and changed recording mappings are not carried forward', () => {
  assert.doesNotThrow(() => assertNoUnobservedDiscoverRegression([before], [after], {}));
  assert.doesNotThrow(() => assertNoUnobservedDiscoverRegression([before], [after], { recordings: [{ creditKey: discoverCreditKey(track), mbid: '00000000-0000-4000-8000-000000000002' }] }));
  const renamed = { ...after, songs: [{ ...after.songs[0], recordings: [{ ...track, artist: 'Different artist' }] }] };
  assert.doesNotThrow(() => assertNoUnobservedDiscoverRegression([before], [renamed], { artistKeys: ['fictional artist'] }));
  assert.doesNotThrow(() => assertNoUnobservedDiscoverRegression([before], [], { artistKeys: ['fictional artist'] }));
});
test('eventual observed catch-up accepts full current edition and invalid scopes hold', () => {
  assert.doesNotThrow(() => assertNoUnobservedDiscoverRegression([before], [{ ...before, catalogRevision: '38' }], {}));
  assert.throws(() => assertNoUnobservedDiscoverRegression([before], [after], { artistKeys: ['Noncanonical Artist'] }), /scope/);
});
