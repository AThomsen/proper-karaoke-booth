import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, createInitialState, type Command, type ShowState } from '../../src/domain/index';
import { receiveShow, retainUnchanged } from '../../src/renderer/retain-library';

const apply = (state: ShowState, command: Command): ShowState => {
  const result = applyCommand(state, { commandId: `c${state.revision}`, showId: state.showId, hostEpoch: state.hostEpoch,
    expectedRevision: state.revision, actor: { role: 'host', id: 'host' }, command }, { autoApprove: true, rotationMode: 'singer' });
  assert.equal(result.outcome.ok, true, JSON.stringify(result.outcome));
  return structuredClone(result.state);
};
const show = () => apply(createInitialState('show', 'epoch'), { type: 'addVersions', versions: ['a', 'b'].map(id =>
  ({ id, title: `Synthetic ${id}`, artist: 'Example', rating: 'unrated', metadataFields: [{ name: 'Album', value: 'Demo' }] })) });

test('a queue update keeps the library references and still delivers the new queue', () => {
  const current = show();
  const next = apply(current, { type: 'request', requestId: 'r1', singerId: null, versionId: 'a' });
  const received = receiveShow(current, next);
  assert.notEqual(next.versions, current.versions);
  assert.equal(received.versions, current.versions);
  assert.equal(received.policy, current.policy);
  assert.deepEqual(received, next);
});

test('added, edited and removed songs, policy and invalid tracks replace the library', () => {
  const current = show();
  for (const command of [
    { type: 'addVersion', version: { id: 'c', title: 'New', artist: 'Example', rating: 'unrated' } },
    { type: 'editVersion', id: 'b', title: 'Renamed', artist: 'Example' },
    { type: 'removeLocalVersions', ids: ['a'] },
  ] as Command[]) {
    const next = apply(current, command);
    assert.equal(receiveShow(current, next).versions, next.versions, command.type);
  }
  const policy = apply(current, { type: 'setPolicy', policy: { ageRestricted: true, includeVersionIds: null, excludeVersionIds: [] } });
  assert.equal(receiveShow(current, policy).policy, policy.policy);
  const invalid = { ...structuredClone(current), invalidTracks: [{ identity: 'x' }] } as unknown as ShowState;
  assert.equal(receiveShow(current, invalid).invalidTracks, invalid.invalidTracks);
  assert.equal('invalidTracks' in receiveShow(invalid, structuredClone(current)), false);
});

test('older updates are ignored and the first one is used as is', () => {
  const older = show(), newer = apply(older, { type: 'addSinger', singer: { id: 's', name: 'Singer' } });
  assert.equal(receiveShow(null, older), older);
  assert.equal(receiveShow(newer, older), newer);
});

test('equality covers reordering, missing keys, nesting and array shape', () => {
  const keeps = (left: unknown, right: unknown) => retainUnchanged(left, right) === left;
  assert.ok(keeps({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }));
  assert.ok(!keeps([1, 2], [2, 1]));
  assert.ok(!keeps({ a: undefined }, { b: undefined }));
  assert.ok(!keeps([], {}));
  assert.ok(!keeps({ a: null }, { a: {} }));
});
