import { createHash } from 'node:crypto';
import { parseProducerCatalogNumber } from '../../src/catalog/producer-track-code';
import { isCatalogRequestTrack, type CatalogRequestTrack } from '../../src/domain/catalog-request';
import { parseDiscoverSnapshot, type DiscoverRecording, type DiscoverSnapshot, type DiscoverSong } from '../../src/domain/discover';
import { songCreditKey } from './enrichment-model';

export type CatalogVersion = CatalogRequestTrack & { videoEntityId?: string };
export type DiscoverBinding = CatalogVersion & {
  videoEntityId: string; kind: 'work' | 'original_recording'; objectId: string; namespace: string; externalId: string;
};
export type DiscoverFact = { objectId: string; field: string; value: string; source?: string; rightsUntil?: string | null };
export type DiscoverPopularity = { objectId: string; listens: string; listeners: string; observedAt: string };
export type DiscoverMetadataEvidence = { basis: 'reviewed' | 'release-context' | 'artist-fallback' | 'model-estimate';
  source: 'tpv' | 'discogs' | 'wikidata' | 'acousticbrainz'; ids?: string[] };
export type DiscoverEvidence = Partial<Record<'genres' | 'styles' | 'moods', DiscoverMetadataEvidence>>;
export type ExportDiscoverSong = DiscoverSong & { metadataEvidence?: DiscoverEvidence };
export type DiscoverArtistReference = { artist: string; genres: string[]; styles?: string[]; metadataEvidence: DiscoverEvidence };
export type ExportDiscoverSnapshot = Omit<DiscoverSnapshot, 'songs'> & { songs: ExportDiscoverSong[]; artistReferences?: DiscoverArtistReference[] };
/** Already reviewed public-credit classification; this does not assert a work or recording identity. */
export type ReviewedCreditClassification = { creditKey: string; genres: string[]; styles: string[]; moods: string[]; metadataEvidence?: DiscoverEvidence };
export type DiscoverProjectionInput = {
  revision: string; catalog: readonly CatalogVersion[]; bindings: readonly DiscoverBinding[];
  facts: readonly DiscoverFact[]; popularity: readonly DiscoverPopularity[];
};
type Identity = Pick<DiscoverBinding, 'objectId' | 'namespace' | 'externalId'>;
type Group = { id: string; primary?: Identity; recordings: CatalogRequestTrack[]; originals: Set<string>; creditKey?: string };
const taxonomy = ['genres', 'styles', 'moods'] as const;
const factField = { genres: 'genre', styles: 'style', moods: 'mood' } as const;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export const discoverCreditKey = songCreditKey;

/** A current public snapshot can be newer than the read-only evidence seed; never invent metadata entity IDs. */
export function withCurrentDiscoverCatalog(input: DiscoverProjectionInput, revision: string, current: readonly CatalogVersion[]): DiscoverProjectionInput {
  const known = new Map(input.catalog.map(row => [row.youtubeId, row.videoEntityId]));
  const ids = new Set(current.map(row => row.youtubeId));
  return { ...input, revision, catalog: current.map(row => ({ ...row,
    ...(known.get(row.youtubeId) ? { videoEntityId: known.get(row.youtubeId) } : {}) })),
  bindings: input.bindings.filter(row => ids.has(row.youtubeId)) };
}

export function validDiscoverEvidence(value: unknown): value is DiscoverEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !(taxonomy as readonly string[]).includes(key))) return false;
  const bases = { tpv: ['reviewed'], discogs: ['reviewed', 'release-context', 'artist-fallback'],
    wikidata: ['reviewed', 'artist-fallback'], acousticbrainz: ['model-estimate'] } as const;
  const ids = { discogs: /^[1-9][0-9]{0,17}$/, wikidata: /^Q[1-9][0-9]{0,17}$/,
    acousticbrainz: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/ };
  return Object.values(value).every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['basis', 'source', 'ids'].includes(key)) ||
        !Object.hasOwn(bases, item.source) || !(bases[item.source as keyof typeof bases] as readonly string[]).includes(item.basis)) return false;
    if (item.source === 'tpv') return !Object.hasOwn(item, 'ids');
    return item.ids === undefined || Array.isArray(item.ids) && item.ids.length > 0 && item.ids.length <= 4 &&
      new Set(item.ids).size === item.ids.length && item.ids.every((id: unknown) => typeof id === 'string' && id.length <= 200 &&
        ids[item.source as keyof typeof ids].test(id));
  });
}

export function canonicalDiscoverEvidence(value: DiscoverEvidence): DiscoverEvidence {
  if (!validDiscoverEvidence(value)) throw new Error('Invalid Discover metadata evidence.');
  return Object.fromEntries(taxonomy.flatMap(field => value[field] ? [[field, { basis: value[field]!.basis, source: value[field]!.source,
    ...(value[field]!.ids ? { ids: [...value[field]!.ids!].sort(compare) } : {}) }]] : []));
}

export function validDiscoverArtistReference(value: unknown): value is DiscoverArtistReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !['artist', 'genres', 'styles', 'metadataEvidence'].includes(key)) ||
      typeof row.artist !== 'string' || !row.artist.trim() || row.artist !== row.artist.trim() || row.artist.length > 500 || /[\p{Cc}\p{Cs}\ufffd]/u.test(row.artist) ||
      !Array.isArray(row.genres) || row.styles !== undefined && !Array.isArray(row.styles) || !validDiscoverEvidence(row.metadataEvidence)) return false;
  const fields = ['genres', 'styles'] as const;
  if (Object.keys(row.metadataEvidence).some(key => !(fields as readonly string[]).includes(key))) return false;
  for (const field of fields) {
    const terms = row[field] as unknown[] | undefined;
    const evidence = row.metadataEvidence[field];
    if (terms && (terms.length > 40 || new Set(terms).size !== terms.length || terms.some(value =>
      typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 160 || /[\p{Cc}\p{Cs}\ufffd]/u.test(value)))) return false;
    if (terms?.length ? !evidence || evidence.basis !== 'artist-fallback' || !['wikidata', 'discogs'].includes(evidence.source) : evidence !== undefined) return false;
  }
  return !!row.genres.length || !!(row.styles as unknown[] | undefined)?.length;
}

export function canonicalDiscoverArtistReference(value: DiscoverArtistReference): DiscoverArtistReference {
  if (!validDiscoverArtistReference(value)) throw new Error('Invalid public Discover artist reference.');
  return { artist: value.artist, genres: [...value.genres].sort(compare),
    ...(value.styles?.length ? { styles: [...value.styles].sort(compare) } : {}),
    metadataEvidence: canonicalDiscoverEvidence(value.metadataEvidence) };
}

function single<T>(values: Iterable<T>): T | undefined {
  const items = new Set(values);
  return items.size === 1 ? items.values().next().value : undefined;
}
function nameValues(values: unknown[]): string[] {
  return [...new Set(values.flatMap(value => typeof value === 'string' ? [value] :
    value && typeof value === 'object' && 'label' in value && typeof value.label === 'string' ? [value.label] : []))]
    .filter(value => !!value.trim() && value.length <= 160).sort(compare);
}
function keysOf(values: unknown[]): string[] | undefined {
  const lists = values.flatMap(value => Array.isArray(value) ?
    [value.flatMap(key => typeof key?.tonic === 'string' && /^[A-G][#b]?$/.test(key.tonic) && ['major', 'minor'].includes(key.mode) ?
      [key.tonic + ' ' + key.mode] : [])] : []);
  const keys = single(lists.filter(list => list.length > 0 && list.length <= 12).map(list => JSON.stringify([...new Set(list)].sort(compare))));
  return keys ? JSON.parse(keys) : undefined;
}
function bpmOf(values: unknown[]): number | undefined {
  return single(values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 500));
}
function trackOf(row: CatalogVersion): CatalogRequestTrack {
  const track = { youtubeId: row.youtubeId, title: row.title, artist: row.artist,
    ...(/^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/.test(row.brandCode ?? '') ? { brandCode: row.brandCode } : {}),
    ...(row.brandSlug !== undefined ? { brandSlug: row.brandSlug } : {}),
    ...(row.brandName !== undefined ? { brandName: row.brandName } : {}),
    ...(row.dateAdded !== undefined ? { dateAdded: row.dateAdded } : {}) };
  if (!isCatalogRequestTrack(track) || /[\p{Cs}\ufffd]/u.test(row.title + row.artist))
    throw new Error('The current catalog contains an invalid public recording.');
  return track;
}
function creditIndex(credits: readonly ReviewedCreditClassification[]) {
  const result = new Map<string, ReviewedCreditClassification>();
  for (const credit of credits) {
    if (!credit || Object.keys(credit).some(key => !['creditKey', ...taxonomy, 'metadataEvidence'].includes(key)) || typeof credit.creditKey !== 'string' ||
        credit.metadataEvidence !== undefined && !validDiscoverEvidence(credit.metadataEvidence))
      throw new Error('Invalid reviewed credit classification.');
    let identity: unknown;
    try { identity = JSON.parse(credit.creditKey); } catch { throw new Error('Invalid reviewed credit classification.'); }
    if (!Array.isArray(identity) || identity.length !== 2 || identity.some(item => typeof item !== 'string') ||
        credit.creditKey !== songCreditKey({ title: identity[0], artist: identity[1] }) || result.has(credit.creditKey) ||
        taxonomy.some(field => !Array.isArray(credit[field]) || credit[field].length > 40 ||
          credit[field].some(value => typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > 160 || /[\p{Cc}\p{Cs}\ufffd]/u.test(value)) ||
          new Set(credit[field]).size !== credit[field].length)) throw new Error('Invalid or duplicate reviewed credit classification.');
    result.set(credit.creditKey, { creditKey: credit.creditKey, genres: [...credit.genres].sort(compare),
      styles: [...credit.styles].sort(compare), moods: [...credit.moods].sort(compare),
      ...(credit.metadataEvidence ? { metadataEvidence: canonicalDiscoverEvidence(credit.metadataEvidence) } : {}) });
  }
  return result;
}

/**
 * Produces v1-shaped display groups, not a claim that matching catalog credits identify a work.
 * Direct version taxonomy partitions a group before it can affect another arrangement.
 * A group over 100 versions is split by sorted video ID into :segment:000001, etc.
 * The complete result can exceed the old snapshot-wide limits; publication must shard/validate it.
 */
export function fullDiscoverProjection(input: DiscoverProjectionInput, credits: readonly ReviewedCreditClassification[] = []): ExportDiscoverSnapshot {
  return project(input, true, credits);
}

/** The historical reviewed-only projection remains available for old clients and publication fallback. */
export function reviewedDiscoverProjection(input: DiscoverProjectionInput): ExportDiscoverSnapshot {
  return project(input, false, []);
}

function project(input: DiscoverProjectionInput, includeUnlinked: boolean, credits: readonly ReviewedCreditClassification[]): ExportDiscoverSnapshot {
  if (!/^[1-9]\d{0,18}$/.test(input.revision)) throw new Error('Invalid Discover catalog revision.');
  const catalog = new Map<string, CatalogVersion>();
  const entityIds = new Set<string>();
  for (const row of input.catalog) {
    trackOf(row);
    if (catalog.has(row.youtubeId) || row.videoEntityId !== undefined && (!row.videoEntityId || entityIds.has(row.videoEntityId)))
      throw new Error('The current catalog contains a duplicate recording identity.');
    catalog.set(row.youtubeId, row);
    if (row.videoEntityId) entityIds.add(row.videoEntityId);
  }
  const byVideo = new Map<string, DiscoverBinding[]>();
  const identities = new Map<string, string>();
  for (const binding of input.bindings) {
    const row = catalog.get(binding.youtubeId);
    if (!row) continue;
    if (row.videoEntityId !== undefined && row.videoEntityId !== binding.videoEntityId || !['work', 'original_recording'].includes(binding.kind) ||
        !binding.objectId || !binding.namespace || !binding.externalId)
      throw new Error('A reviewed binding does not belong to the current catalog.');
    const identity = JSON.stringify([binding.kind, binding.namespace, binding.externalId]);
    if (identities.has(binding.objectId) && identities.get(binding.objectId) !== identity)
      throw new Error('A reviewed entity has conflicting identities.');
    identities.set(binding.objectId, identity);
    const rows = byVideo.get(binding.youtubeId) ?? [];
    rows.push(binding);
    byVideo.set(binding.youtubeId, rows);
  }
  const groups = new Map<string, Group>();
  for (const row of [...catalog.values()].sort((a, b) => compare(a.youtubeId, b.youtubeId))) {
    const rows = byVideo.get(row.youtubeId) ?? [];
    const work = single(rows.filter(binding => binding.kind === 'work').map(binding => binding.objectId));
    const original = single(rows.filter(binding => binding.kind === 'original_recording').map(binding => binding.objectId));
    // Conflicting work matches are not silently replaced by one original recording match.
    const primary = work || !rows.some(binding => binding.kind === 'work') ? rows.find(binding => binding.objectId === (work ?? original)) : undefined;
    if (!primary && !includeUnlinked) continue;
    const creditKey = primary ? undefined : songCreditKey(row);
    const id = primary ? primary.namespace + ':' + primary.externalId : 'catalog-credit:' + hash(creditKey!);
    const key = primary ? 'entity:' + primary.objectId : 'credit:' + creditKey;
    const group = groups.get(key) ?? { id, primary, recordings: [], originals: new Set<string>(), creditKey };
    group.recordings.push(trackOf(row));
    for (const binding of rows) if (primary && binding.kind === 'original_recording') group.originals.add(binding.objectId);
    groups.set(key, group);
  }
  const facts = new Map<string, Map<string, unknown[]>>();
  const factSources = new Map<string, Set<string>>();
  for (const row of input.facts) {
    const fields = facts.get(row.objectId) ?? new Map<string, unknown[]>();
    const values = fields.get(row.field) ?? [];
    values.push(JSON.parse(row.value));
    fields.set(row.field, values);
    facts.set(row.objectId, fields);
    const sourceKey = row.objectId + ':' + row.field;
    factSources.set(sourceKey, new Set([...(factSources.get(sourceKey) ?? []), row.source ?? 'tpv']));
  }
  const metrics = new Map<string, DiscoverPopularity[]>();
  for (const row of input.popularity) metrics.set(row.objectId, [...metrics.get(row.objectId) ?? [], row]);
  const classifications = creditIndex(credits);
  const songs: ExportDiscoverSong[] = [];
  for (const group of groups.values()) {
    const original = single(group.originals);
    const data = (field: string) => [...(group.primary ? facts.get(group.primary.objectId)?.get(field) ?? [] : []),
      ...(original && original !== group.primary?.objectId ? facts.get(original)?.get(field) ?? [] : [])];
    const metadata = original ? facts.get(original) : undefined;
    const releases = data('release_date').flatMap(value => value && typeof value === 'object' && 'year' in value &&
      typeof value.year === 'number' && Number.isInteger(value.year) ? [value.year] : []);
    const metric = original ? single((metrics.get(original) ?? []).map(row => JSON.stringify(row))) : undefined;
    const popularity: DiscoverPopularity | undefined = metric ? JSON.parse(metric) : undefined;
    const credit = group.creditKey ? classifications.get(group.creditKey) : undefined;
    const evidenceFor = (objects: (string | undefined)[], field: string): DiscoverMetadataEvidence => {
      const sources = new Set(objects.flatMap(object => object ? [...factSources.get(object + ':' + field) ?? []] : []));
      // Reviewing a classifier output does not turn its underlying estimate into an observed fact.
      if (sources.has('acousticbrainz')) return { basis: 'model-estimate', source: 'acousticbrainz' };
      const source = single(sources);
      return { basis: 'reviewed', source: source && ['discogs', 'wikidata'].includes(source) ?
        source as DiscoverMetadataEvidence['source'] : 'tpv' };
    };
    const base = Object.fromEntries(taxonomy.map(field => [field, nameValues(data(factField[field])).length ?
      nameValues(data(factField[field])) : credit?.[field] ?? []])) as Pick<DiscoverSong, typeof taxonomy[number]>;
    const baseEvidence = Object.fromEntries(taxonomy.flatMap(field => base[field].length ? [[field,
      nameValues(data(factField[field])).length ? evidenceFor([group.primary?.objectId, original], factField[field]) :
        credit?.metadataEvidence?.[field] ?? { basis: 'reviewed', source: 'tpv' }]] : [])) as DiscoverEvidence;
    const partitions = new Map<string, { terms: typeof base; evidence: DiscoverEvidence; recordings: DiscoverRecording[] }>();
    for (const track of group.recordings) {
      const entityId = catalog.get(track.youtubeId)!.videoEntityId ?? byVideo.get(track.youtubeId)?.[0]?.videoEntityId;
      const fields = entityId ? facts.get(entityId) : undefined;
      const terms = Object.fromEntries(taxonomy.map(field => {
        const direct = nameValues(fields?.get(factField[field]) ?? []);
        return [field, direct.length ? direct : base[field]];
      })) as typeof base;
      const evidence = Object.fromEntries(taxonomy.flatMap(field => terms[field].length ? [[field,
        nameValues(fields?.get(factField[field]) ?? []).length ? evidenceFor([entityId], factField[field]) : baseEvidence[field]]] : [])) as DiscoverEvidence;
      const key = JSON.stringify({ terms, evidence });
      const partition = partitions.get(key) ?? { terms, evidence, recordings: [] };
      const duration = single((fields?.get('duration_seconds') ?? []).filter((value): value is number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 21600));
      partition.recordings.push({ ...track,
        catalogNumber: parseProducerCatalogNumber(single(fields?.get('producer_track_code') ?? []), track.brandCode),
        durationSeconds: duration === undefined ? undefined : Math.round(duration),
        arrangementBpm: bpmOf(fields?.get('bpm') ?? []), arrangementKeys: keysOf(fields?.get('keys') ?? []) });
      partitions.set(key, partition);
    }
    for (const [key, partition] of [...partitions].sort(([a], [b]) => compare(a, b))) {
      // Variant identifiers describe a projection partition, independently of source work identity.
      const id = partitions.size === 1 ? group.id : 'projection-variant:' + hash(JSON.stringify([group.id, key]));
      const recordings = partition.recordings.sort((a, b) => compare(a.youtubeId, b.youtubeId));
      const segmented = recordings.length > 100;
      for (let offset = 0; offset < recordings.length; offset += 100) {
        const first = recordings[0];
        const song: ExportDiscoverSong = { id: id + (segmented ? ':segment:' + String(offset / 100 + 1).padStart(6, '0') : ''),
          title: single(nameValues(data('title'))) ?? first.title,
          artist: single(nameValues(data('artist_credit'))) ?? (first.artist.trim() ? first.artist : 'Unknown artist'),
          ...partition.terms, ...(Object.keys(partition.evidence).length ? { metadataEvidence: partition.evidence } : {}),
          recordings: recordings.slice(offset, offset + 100), releaseYear: single(releases),
          originalBpm: bpmOf(metadata?.get('bpm') ?? []), originalKeys: keysOf(metadata?.get('keys') ?? []),
          ...(popularity ? { popularity: { listens: Number(popularity.listens), listeners: Number(popularity.listeners), observedAt: popularity.observedAt } } : {}) };
        const parsed = parseDiscoverSnapshot({ version: 1, catalogRevision: input.revision, songs: [song] });
        if (!parsed) throw new Error('Discover projection contains invalid or oversized song metadata.');
        songs.push({ ...parsed.songs[0], ...(song.metadataEvidence ? { metadataEvidence: song.metadataEvidence } : {}) });
      }
    }
  }
  songs.sort((a, b) => compare(a.id, b.id));
  const ids = new Set<string>();
  const videos = new Set<string>();
  for (const song of songs) {
    if (ids.has(song.id)) throw new Error('Discover projection contains a duplicate display group.');
    ids.add(song.id);
    for (const recording of song.recordings) {
      if (videos.has(recording.youtubeId)) throw new Error('Discover projection contains a duplicate recording.');
      videos.add(recording.youtubeId);
    }
  }
  if (includeUnlinked && (videos.size !== catalog.size || [...catalog.keys()].some(id => !videos.has(id))))
    throw new Error('Discover projection lost a current catalog recording.');
  return { version: 1, catalogRevision: input.revision, songs };
}
