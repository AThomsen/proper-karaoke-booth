import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, createInitialState, type Command, type ShowState, type Version } from '../../src/domain/index';
import { isVersionSuperseded, supersededRecordingIds } from '../../src/domain/preferred-recordings';

const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
const run = (state: ShowState, command: Command) => applyCommand(state, { commandId: `c${state.receipts.length}`, showId: state.showId,
  hostEpoch: state.hostEpoch, expectedRevision: state.revision, actor: { role: 'host', id: 'host' }, command }, { autoApprove: true, rotationMode: 'singer' });
const song = (id: string, extra: Partial<Version> = {}): Version => ({ id, title: `Song ${id}`, artist: 'Example', rating: 'unrated', ...extra });
const show = () => freeze(run(createInitialState('show', 'epoch'), { type: 'addVersions', versions: ['a', 'b', 'c'].map(id => song(id)) }).state);

test('queue commands and rejected commands share the library without changing the original show', () => {
  const original = show(), text = JSON.stringify(original);
  const queued = run(original, { type: 'request', requestId: 'r1', singerId: null, versionId: 'a' });
  assert.equal(queued.outcome.ok, true);
  assert.equal(queued.state.versions, original.versions);
  assert.notEqual(queued.state.requests, original.requests);
  const rejected = run(original, { type: 'addVersions', versions: [song('d'), song('a')] });
  assert.equal(rejected.outcome.ok, false);
  assert.equal(rejected.state.versions, original.versions);
  assert.equal(JSON.stringify(original), text);
});

test('library commands replace only the songs they change', () => {
  const original = show(), text = JSON.stringify(original);
  const added = run(original, { type: 'addVersion', version: song('d') }).state;
  assert.deepEqual(added.versions.map(item => item.id), ['a', 'b', 'c', 'd']);
  const edited = run(original, { type: 'editVersion', id: 'b', title: ' Renamed ', artist: 'Example', isDuet: true }).state;
  assert.deepEqual(edited.versions[1], song('b', { title: 'Renamed', isDuet: true }));
  const removed = run(original, { type: 'removeLocalVersions', ids: ['b'] }).state;
  assert.equal(removed.versions[1].removedFromLibrary, true);
  for (const next of [added, edited, removed]) {
    assert.notEqual(next.versions, original.versions);
    assert.equal(next.versions[0], original.versions[0]);
    assert.equal(next.versions[2], original.versions[2]);
  }
  assert.equal(JSON.stringify(original), text);
});

test('remembered disc codes follow filename and song changes, and both checks agree', () => {
  const versions = ['a', 'b', 'c', 'd'].map(id => song(id, { title: 'Same Song' }));
  const name = (code: string) => `${code} - Example - Same Song.mp4`;
  const first = { a: name('SC1234-01'), b: name('SC1234-02'), c: name('SC1234-02'), d: 'unrelated.mp4' };
  const agree = (items: readonly Version[], filenames: Record<string, string>) => {
    const ids = supersededRecordingIds(items, filenames);
    for (const item of items) assert.equal(isVersionSuperseded(items, item.id, { recordingFilenames: () => filenames }), ids.has(item.id), item.id);
    return [...ids].sort();
  };
  const before = agree(versions, first);
  assert.ok(before.includes('a'), JSON.stringify(before));
  assert.deepEqual(agree(versions, first), before);
  assert.ok(!agree(versions, { ...first, a: name('SC1234-09') }).includes('a'));
  assert.ok(!agree(versions.map(item => item.id === 'a' ? { ...item, title: 'Other Song' } : item), first).includes('a'));
});
