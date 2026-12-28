import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCommand, createInitialState, orderedFuture, type RequestStatus, type ShowState } from '../../src/domain';
import { endShowState } from '../../src/domain/end-show';

test('End Show clears unfinished requests and offers without consuming a turn or discarding history', () => {
  const original = createInitialState('show', 'old-epoch');
  const version = { id: 'song', title: 'Signal Check', artist: 'Synthetic Artist', rating: 'clean' as const };
  const singer = { id: 'one', name: 'QA Singer' };
  const statuses: RequestStatus[] = ['pending', 'accepted', 'staged', 'playing', 'completed', 'skipped', 'rejected', 'withdrawn'];
  const offer = { id: 'offer', scope: 'lan', versionId: version.id, requesterId: singer.id, targetId: 'two' };
  const state: ShowState = {
    ...original, revision: 12, versions: [version], singers: [singer],
    requests: statuses.map(status => ({ id: status, status, versionId: version.id, singerId: singer.id, round: 1, order: 1 })),
    playback: { requestId: 'playing', generationId: 'old-track', status: 'paused' },
    stagedRequestId: 'staged', promotedRequestId: 'accepted', manualQueueOrder: ['accepted', 'staged'],
    finalTurnBegun: true, nextStartAtMs: 1000, nextGapMs: 1000,
    songOffers: [{ ...offer, status: 'offered' }, { ...offer, id: 'done', status: 'fulfilled' }],
    songInvitations: [{ ...offer, id: 'duet', mode: 'duet', status: 'claimed', claim: { singerId: 'one', requestId: 'staged' } }],
  };
  const result = endShowState(state, 'new-epoch');
  assert.equal(result.requestsCleared, 4);
  assert.deepEqual(result.state.requests.map(request => request.status),
    ['removed', 'removed', 'removed', 'removed', 'completed', 'skipped', 'rejected', 'withdrawn']);
  assert.deepEqual(result.state.versions, [version]);
  assert.deepEqual(result.state.singers, [singer]);
  assert.deepEqual(result.state.points, state.points);
  assert.equal(result.state.showId, state.showId);
  assert.equal(result.state.revision, 13);
  assert.equal(result.state.hostEpoch, 'new-epoch');
  assert.equal(result.state.playback, null);
  assert.equal(result.state.stagedRequestId, null);
  assert.equal(result.state.promotedRequestId, null);
  assert.deepEqual(result.state.manualQueueOrder, []);
  assert.equal(result.state.nextStartAtMs, undefined);
  assert.equal(result.state.nextGapMs, undefined);
  assert.deepEqual(orderedFuture(result.state, 'singer'), []);
  assert.deepEqual(result.state.songOffers?.map(item => item.status), ['closed', 'fulfilled']);
  assert.equal(result.state.songInvitations?.[0].status, 'closed');
  assert.deepEqual(state.requests.map(request => request.status), statuses);
  assert.equal(state.songOffers?.[0].status, 'offered');

  const delayed = applyCommand(result.state, {
    showId: state.showId, hostEpoch: state.hostEpoch, expectedRevision: state.revision, commandId: 'old-completion',
    actor: { role: 'engine', id: 'engine' }, command: { type: 'complete', generationId: 'old-track' },
  }, { autoApprove: true, rotationMode: 'singer' });
  assert.equal(delayed.outcome.ok, false);
  if (!delayed.outcome.ok) assert.equal(delayed.outcome.code, 'STALE_SHOW');
  assert.equal(delayed.state.playback, null);
});
