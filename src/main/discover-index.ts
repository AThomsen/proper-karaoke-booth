import { discoverRequestTrack, DISCOVER_PAGE_SIZE, filterDiscover, type ArtistReference, type DiscoverFacet, type DiscoverPage, type DiscoverQuery, type DiscoverResult, type DiscoverSong } from '../domain/discover';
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
  private readonly artists = {
    genres: new Map<string, ArtistReference | null>(),
    styles: new Map<string, ArtistReference | null>(),
  };
  private links = new Map<string, DiscoverSong>();
  constructor(readonly data: DiscoverData) {
    for (const song of data.snapshot.songs) {
      unique(this.names, key(song), song);
      for (const track of song.recordings) {
        this.video.set(track.youtubeId, song);
        unique(this.names, key(track), song);
      }
      this.indexArtist(song);
    }
    for (const reference of data.artistReferences ?? []) this.indexArtist(reference);
  }

  // Resolve public video IDs locally. Library titles and private playlist
  // contents never become catalog searches or network query parameters.
  recordings(ids: string[]) {
    return ids.flatMap(id => {
      const song = this.video.get(id);
      const recording = song?.recordings.find(row => row.youtubeId === id);
      return recording ? [discoverRequestTrack(recording)] : [];
    });
  }

  private indexArtist(row: ArtistReference) {
    const artist = normalizeBlacklistIdentity(row.artist);
    if (!artist) return;
    for (const field of ['genres', 'styles'] as const) {
      const evidence = row.metadataEvidence?.[field];
      if (evidence?.basis !== 'artist-fallback' || !row[field].length) continue;
      const references = this.artists[field];
      const previous = references.get(artist);
      if (previous === undefined) references.set(artist, row);
      else if (!previous || JSON.stringify(previous[field]) !== JSON.stringify(row[field]) ||
        JSON.stringify(previous.metadataEvidence?.[field]) !== JSON.stringify(evidence)) references.set(artist, null);
    }
  }
  /** Complete derived index, rebuilt on launch, on import, and on metadata change.
   * No local names, paths or matches are written into the public edition cache. */
  scan(library: DiscoverLocal[]) {
    const links = new Map<string, DiscoverSong>();
    for (const row of library) {
      const name = key(row);
      const match = (row.youtubeId && this.video.get(row.youtubeId)) || this.names.get(name);
      const artist = normalizeBlacklistIdentity(row.artist);
      let local: DiscoverSong = match || {
        id: 'local:' + row.id, title: row.title, artist: row.artist, recordings: [],
        genres: [], styles: [], moods: [],
      };
      if (!match || normalizeBlacklistIdentity(match.artist) === artist) {
        for (const field of ['genres', 'styles'] as const) {
          if (local[field].length) continue;
          const reference = this.artists[field].get(artist);
          if (reference) local = {
            ...local, [field]: reference[field],
            metadataEvidence: { ...local.metadataEvidence, [field]: reference.metadataEvidence?.[field] },
          };
        }
      }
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
      if (allowed && group.recordings.length) {
        // Include the local match's extra labelled context without altering the cached catalog.
        group.genres = match.genres;
        group.styles = match.styles;
        group.metadataEvidence = match.metadataEvidence;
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
