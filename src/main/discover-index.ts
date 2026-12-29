import { DISCOVER_PAGE_SIZE, filterDiscover, type DiscoverFacet, type DiscoverPage, type DiscoverQuery, type DiscoverResult, type DiscoverSong } from '../domain/discover';
import { compileSongBlacklist, normalizeBlacklistIdentity, type GlobalSongBlacklist } from '../domain/song-blacklist';
import type { DiscoverData } from './discover-cache';

export type DiscoverLocal = { id: string; title: string; artist: string; label: string; youtubeId?: string };
export type DiscoverScope = GlobalSongBlacklist & {
  library: DiscoverLocal[];
  blockedVideos: string[];
  catalogAllowed: boolean;
  includeNew: boolean;
  excluded: string[];
  recent: [string, number][];
};
const fields: DiscoverFacet[] = ['genres', 'styles', 'moods'];
const tagged = (song: DiscoverSong) => fields.some(key => song[key].length > 0);
function key(track: { title: string; artist: string }) {
  return track.artist.trim() ? JSON.stringify([normalizeBlacklistIdentity(track.artist), normalizeBlacklistIdentity(track.title)]) : '';
}
function unique(map: Map<string, DiscoverSong | null>, id: string, song: DiscoverSong) {
  if (id) map.set(id, map.has(id) && map.get(id) !== song ? null : song);
}

/** Rebuilt for each verified catalog edition. Matching never changes recording
 * identity. Even an exact artist/title match can convey tags only. */
export class DiscoverIndex {
  private readonly video = new Map<string, DiscoverSong>();
  private readonly names = new Map<string, DiscoverSong | null>();
  private readonly artists = new Map<string, DiscoverSong | null>();
  private links = new Map<string, DiscoverSong>();
  constructor(readonly data: DiscoverData) {
    for (const song of data.snapshot.songs) {
      unique(this.names, key(song), song);
      for (const track of song.recordings) {
        this.video.set(track.youtubeId, song);
        unique(this.names, key(track), song);
      }
      // Only reuse tags explicitly sourced at artist level and agreed by all
      // entries for that name. Do not turn one recording's mood into an artist trait.
      const artist = normalizeBlacklistIdentity(song.artist);
      if (!artist) continue;
      const fallback = song.metadataEvidence?.genres?.basis === 'artist-fallback' && song.genres.length;
      if (!fallback) continue;
      const previous = this.artists.get(artist);
      if (previous === undefined) this.artists.set(artist, song);
      else if (!previous || JSON.stringify(previous.genres) !== JSON.stringify(song.genres) ||
          JSON.stringify(previous.metadataEvidence?.genres?.ids) !== JSON.stringify(song.metadataEvidence?.genres?.ids)) this.artists.set(artist, null);
    }
  }
  /** Complete derived index, rebuilt on launch, on import, and on metadata change.
   * No local names, paths or matches are written into the public edition cache. */
  scan(library: DiscoverLocal[]) {
    const links = new Map<string, DiscoverSong>();
    for (const row of library) {
      const name = key(row);
      const match = (row.youtubeId && this.video.get(row.youtubeId)) || this.names.get(name);
      if (match) { links.set(row.id, match); continue; }
      const artist = this.artists.get(normalizeBlacklistIdentity(row.artist));
      const local: DiscoverSong = {
        id: 'local:' + row.id, title: row.title, artist: row.artist, recordings: [],
        genres: artist?.genres ?? [], styles: [], moods: [],
        ...(artist && { metadataEvidence: { genres: artist.metadataEvidence?.genres } }),
      };
      links.set(row.id, local);
    }
    this.links = links;
  }

  browse(scope: DiscoverScope, query: DiscoverQuery): DiscoverResult {
    this.scan(scope.library);
    const blacklist = compileSongBlacklist(scope);
    const blocked = new Set(scope.blockedVideos), excluded = new Set(scope.excluded);
    const recent = new Map(scope.recent);
    const saved = new Set(scope.library.map(item => item.youtubeId).filter(Boolean));
    const visible = new Map<string, DiscoverSong>();
    const online = scope.catalogAllowed && !query.libraryOnly;
    if (online) for (const song of this.data.snapshot.songs) {
      if (blacklist.isBlocked(song)) continue;
      const recordings = song.recordings.filter(track =>
        !blocked.has(track.youtubeId) && !blacklist.isBlocked(track) &&
        (saved.has(track.youtubeId) || scope.includeNew && !excluded.has('catalog:youtube:' + track.youtubeId)));
      if (recordings.length) visible.set(song.id, { ...song, recordings });
    }
    let annotated = 0;
    for (const row of scope.library) {
      const match = this.links.get(row.id);
      if (!match || blacklist.isBlocked(row)) continue;
      const allowed = !blacklist.isBlocked(match);
      if (allowed && tagged(match)) annotated++;
      const id = allowed ? match.id : 'local:' + row.id;
      let group = visible.get(id);
      if (!group) {
        group = { id, title: row.title, artist: row.artist, recordings: [],
          genres: allowed ? match.genres : [], styles: allowed ? match.styles : [], moods: allowed ? match.moods : [],
          metadataEvidence: allowed ? match.metadataEvidence : undefined };
        visible.set(id, group);
      }
      if (!row.youtubeId || !group.recordings.some(recording => recording.youtubeId === row.youtubeId))
        (group.library ??= []).push({ id: row.id, label: row.label });
      group.performed = (group.performed ?? 0) + (recent.get(row.id) ?? 0);
    }
    if (!visible.size && !scope.catalogAllowed) return { status: 'disabled' };
    if (!visible.size && this.data.source === 'offline') return { status: 'unavailable' };
    const songs = [...visible.values()];
    const terms: Record<DiscoverFacet, Map<string, number>> = { genres: new Map(), styles: new Map(), moods: new Map() };
    let classified = 0;
    for (const song of songs) {
      if (tagged(song)) classified++;
      for (const field of fields) for (const label of song[field]) terms[field].set(label, (terms[field].get(label) ?? 0) + 1);
    }
    const facets: DiscoverPage['facets'] = { genres: [], styles: [], moods: [] };
    for (const field of fields) facets[field] = [...terms[field]].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const matches = filterDiscover(songs, query.filters).sort((a,b) => {
      const rank = query.sort === 'listened' ? (b.popularity?.listeners ?? -1) - (a.popularity?.listeners ?? -1) :
        query.sort === 'sung' ? (b.performed ?? 0) - (a.performed ?? 0) : 0;
      return rank || a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist) || a.id.localeCompare(b.id);
    });
    const offset = query.offset < matches.length ? query.offset : 0;
    return { status: 'ready', snapshot: { ...this.data.snapshot, songs: matches.slice(offset, offset + DISCOVER_PAGE_SIZE) },
      page: { offset, total: songs.length, matches: matches.length, classified, facets, scanned: scope.library.length,
        tagged: annotated, source: scope.catalogAllowed ? this.data.source : 'offline' } };
  }
}
