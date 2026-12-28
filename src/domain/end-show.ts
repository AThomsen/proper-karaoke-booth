import type { RequestStatus, ShowState } from './index';
import type { SongOffer } from './song-offers';

const unfinishedRequests = new Set<RequestStatus>(['pending', 'accepted', 'staged', 'playing']);

function closeOffers<T extends SongOffer>(offers: readonly T[]): T[] {
  return offers.map(offer => offer.status === 'closed' || offer.status === 'fulfilled'
    ? offer : { ...offer, status: 'closed' });
}

/** Clear unfinished turns without converting any of them into completed history. */
export function endShowState(state: ShowState, hostEpoch: string): { state: ShowState; requestsCleared: number } {
  let requestsCleared = 0;
  const requests = state.requests.map(request => {
    if (!unfinishedRequests.has(request.status)) return request;
    requestsCleared++;
    return { ...request, status: 'removed' as const };
  });
  return {
    requestsCleared,
    state: {
      ...state, hostEpoch, revision: state.revision + 1, requests,
      playback: null, stagedRequestId: null, promotedRequestId: null, manualQueueOrder: [],
      finalTurnBegun: false, nextStartAtMs: undefined, nextGapMs: undefined,
      ...(state.songOffers && { songOffers: closeOffers(state.songOffers) }),
      ...(state.songInvitations && { songInvitations: closeOffers(state.songInvitations) }),
    },
  };
}
