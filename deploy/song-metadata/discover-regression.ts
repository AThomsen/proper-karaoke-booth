import { songCreditKey } from './enrichment-model';
import type { ExportDiscoverSnapshot, ExportDiscoverSong } from './discover-projection';

export class PartialDiscoverRegressionError extends Error {
  constructor(readonly drops: number) { super('Unobserved retained classifications require further catch-up before publication.'); }
}
type Unobserved = { artistKeys?: readonly string[]; recordings?: readonly { creditKey: string; mbid: string }[] };
const artistKey = (artist: string) => JSON.parse(songCreditKey({ artist, title: '' }))[1] as string;
function canonicalCredit(value: string) {
  try { const parts: unknown = JSON.parse(value); return Array.isArray(parts) && parts.length === 2 &&
    parts.every(part => typeof part === 'string') && songCreditKey({ title: parts[0], artist: parts[1] }) === value; }
  catch { return false; }
}

/** Holds the whole candidate; never copies old, expired or wrong-identity evidence into a new edition. */
export function assertNoUnobservedDiscoverRegression(previous: readonly ExportDiscoverSnapshot[], next: readonly ExportDiscoverSnapshot[], unobserved: Unobserved) {
  if (unobserved.artistKeys && (!Array.isArray(unobserved.artistKeys) || unobserved.artistKeys.length > 40000 ||
      unobserved.artistKeys.some(key => typeof key !== 'string' || !key.length || key.length > 500 || key !== artistKey(key))) ||
      unobserved.recordings && (!Array.isArray(unobserved.recordings) || unobserved.recordings.length > 250000 ||
      unobserved.recordings.some(row => !row || typeof row.creditKey !== 'string' || row.creditKey.length > 2200 || !canonicalCredit(row.creditKey) ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.mbid))))
    throw new Error('Invalid unobserved classification scope.');
  const artists = new Set(unobserved.artistKeys), recordings = new Map(unobserved.recordings?.map(row => [row.creditKey, row.mbid]));
  const current = new Map<string, { song: ExportDiscoverSong; creditKey: string }>();
  for (const section of next) for (const song of section.songs) for (const track of song.recordings)
    current.set(track.youtubeId, { song, creditKey: songCreditKey(track) });
  let drops = 0;
  for (const section of previous) for (const song of section.songs) for (const track of song.recordings) {
    const retained = current.get(track.youtubeId), creditKey = songCreditKey(track);
    // A changed public credit/mapping does not authorize reuse of its old artist or recording evidence.
    if (!retained || retained.creditKey !== creditKey) continue;
    for (const field of ['genres', 'styles'] as const) if (song[field].length && !retained.song[field].length &&
        song.metadataEvidence?.[field]?.source === 'wikidata' && song.metadataEvidence[field]!.basis === 'artist-fallback' &&
        artists.has(artistKey(track.artist))) drops++;
    if (song.moods.length && !retained.song.moods.length && song.metadataEvidence?.moods?.source === 'acousticbrainz' &&
        song.metadataEvidence.moods.basis === 'model-estimate' &&
        song.metadataEvidence.moods.ids?.includes(recordings.get(creditKey) ?? '')) drops++;
  }
  if (drops) throw new PartialDiscoverRegressionError(drops);
}
