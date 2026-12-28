import type { ShowState, Version } from './index';
import { sourceForVersion } from './source-visibility';

export type InvalidTrack = {
  id: string; service: string; identity: string; artist: string; title: string;
  at: number; reason: 'manual' | 'preparation' | 'stall' | 'decoder';
};

// Source IDs are stable across search results, refreshes and local caching.
// A local version points to the verified file in the private media table.
export function recordingIdentity(version: Pick<Version, 'id' | 'source'>): string {
  const s = version.source;
  if (!s) return JSON.stringify(['local', version.id]);
  switch (s.provider) {
    case 'karafun': return JSON.stringify([s.provider, s.catalog, s.songId]);
    case 'partytyme': case 'youtube': return JSON.stringify([s.provider, s.videoId]);
    case 'dropbox': return JSON.stringify([s.provider, s.accountScope, s.fileId]);
    case 'google-drive': case 'ftp': return JSON.stringify([s.provider, s.libraryId, s.fileId]);
    case 'singa': return JSON.stringify([s.provider, version.id]);
  }
}

export function invalidRecording(state: Pick<ShowState, 'invalidTracks'>, version: Pick<Version,'id'|'source'>) {
  if (!state.invalidTracks?.length) return false;
  const key = recordingIdentity(version);
  return state.invalidTracks.some(entry => entry.identity === key);
}

export function invalidateTrack(state: ShowState, version: Version, reason: InvalidTrack['reason'], at: number, generation?: string): ShowState {
  if (invalidRecording(state, version)) return state;
  const identity = recordingIdentity(version);
  const affected = new Set(state.versions.filter(v => recordingIdentity(v) === identity).map(v => v.id));
  const removed = new Set(state.requests.filter(r => affected.has(r.versionId) &&
    ['playing','pending','accepted','staged'].includes(r.status)).map(r => r.id));
  const active = state.playback && removed.has(state.playback.requestId);
  if (active && (reason === 'manual' || state.playback?.generationId !== generation) ||
      generation && (!active || state.playback?.generationId !== generation)) throw new Error('Stop this recording before marking it invalid.');
  const entry: InvalidTrack = { identity, id: version.id, service: sourceForVersion(version),
    artist: version.artist, title: version.title, reason, at };
  return {
    ...state, invalidTracks: [...state.invalidTracks ?? [], entry], revision: state.revision + 1,
    requests: state.requests.map(r => removed.has(r.id) ? { ...r, status: 'removed' } : r),
    ...(active && { playback: null, finalTurnBegun: false }),
    ...(state.stagedRequestId && removed.has(state.stagedRequestId) && { stagedRequestId: null }),
    ...(state.promotedRequestId && removed.has(state.promotedRequestId) && { promotedRequestId: null }),
    ...(state.manualQueueOrder && { manualQueueOrder: state.manualQueueOrder.filter(id => !removed.has(id)) }),
  };
}

export function restoreTrack(state: ShowState, id: string): ShowState {
  if (!state.invalidTracks?.some(entry => entry.id === id)) throw new Error('That recording is no longer marked invalid.');
  return { ...state, invalidTracks: state.invalidTracks.filter(entry => entry.id !== id), revision: state.revision + 1 };
}
