import { extname } from 'node:path';
import { performerIds } from '../domain/performers';
import type { ShowState, Version } from '../domain';
import { sourceForVersion } from '../domain/source-visibility';
import type { IncidentCategory } from '../shared/incidents';
import type { StoredMedia } from './store';
import { IncidentStore } from './incident-store';

export type IncidentContext = {
  state?: ShowState; song?: Version; media?: StoredMedia; requestId?: string;
  slug?: string | null; share: boolean;
};

export function recordIncident(log: IncidentStore, name: string, details: string, category: IncidentCategory, ctx: IncidentContext) {
  const { song, media, state, requestId } = ctx;
  const request = state?.requests.find(r => r.id === requestId);
  const singers = request ? performerIds(request).map(id => state?.singers.find(s => s.id === id)?.name).filter(Boolean) : [];
  const file = !song?.source && (media?.sourcePath || media?.path);
  return log.record({
    name, details, category, room_name: ctx.slug ?? null,
    associated_user: singers.join(' & ') || null,
    track_details: song ? {
      version_id: song.id, title: song.title, artist: song.artist,
      service: sourceForVersion(song), file_path: file || null,
      filetype: song.localFormat ?? (song.source?.provider === 'karafun' ? 'kit' :
        media?.path ? extname(file || media.path).slice(1).toLowerCase() : null),
      duration_seconds: song.localDurationSeconds ?? null,
      encoding: song.metadataFields?.find(item => /^(codec|encoding)$/i.test(item.name))?.value ?? null,
      rating: song.rating, track_number: song.trackNumber ?? null, dj_code: song.djCode ?? null,
      provider_id: song.source?.provider === 'karafun' ? song.source.songId :
        song.source && 'videoId' in song.source ? song.source.videoId : null,
    } : null,
  }, ctx.share);
}
