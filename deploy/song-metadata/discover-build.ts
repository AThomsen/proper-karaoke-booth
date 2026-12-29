/** Public classification projection only: never writes metadata identities or account data. */
import { createHash } from 'node:crypto';
import { songCreditKey } from './enrichment-model';
import { canonicalDiscoverEvidence, fullDiscoverProjection, reviewedDiscoverProjection, validDiscoverEvidence,
  withCurrentDiscoverCatalog, type CatalogVersion, type DiscoverEvidence, type DiscoverProjectionInput,
  type ReviewedCreditClassification } from './discover-projection';
import type { DiscogsBulkResult } from './discogs-bulk';
import type { WikidataCatalogResult } from './wikidata-catalog';
import { createDiscoverPublication } from './discover-shards';

type AcousticCreditResult = { version: 1; source: 'acousticbrainz'; decision: 'candidate'; licence: 'CC0-1.0';
  catalogRevision: string; catalogSourceDataSha256: string; credits: ReviewedCreditClassification[] };
export type CurrentPublicCatalog = { version: 1; source: 'karaoke-nerds-public-projection'; catalogRevision: string;
  sourceDataSha256: string; records: CatalogVersion[] };
const fields = ['genres', 'styles', 'moods'] as const;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const safeLabel = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 160 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(value);

/** Applies a reviewed source policy to public credits; this asserts no work/recording identity. */
export function mergePublicClassifications(catalog: readonly CatalogVersion[], inputs: {
  wikidata?: WikidataCatalogResult; discogs?: DiscogsBulkResult; acousticbrainz?: AcousticCreditResult;
}): { credits: ReviewedCreditClassification[]; counts: Record<string, number> } {
  const publicCredits = new Set(catalog.map(songCreditKey)), byCredit = new Map<string, ReviewedCreditClassification>();
  const counts = { wikidataCredits: 0, discogsCredits: 0, acousticbrainzCredits: 0, discogsSkippedCredits: 0 };
  const counted = { wikidata: new Set<string>(), discogs: new Set<string>(), acousticbrainz: new Set<string>() };
  const accept = (credit: ReviewedCreditClassification, source: 'wikidata' | 'discogs' | 'acousticbrainz',
    fieldAllowed: (field: typeof fields[number]) => boolean = () => true) => {
    if (!credit || !validDiscoverEvidence(credit.metadataEvidence) ||
        fields.some(field => !Array.isArray(credit[field]) || credit[field].length > 40 ||
          credit[field].some(value => !safeLabel(value)) || new Set(credit[field]).size !== credit[field].length ||
          !!credit[field].length !== !!credit.metadataEvidence?.[field] ||
          credit.metadataEvidence?.[field] && credit.metadataEvidence[field]!.source !== source))
      throw new Error('Public classification does not match its bounded source policy.');
    if (source !== 'acousticbrainz' && credit.moods.length || source === 'acousticbrainz' && (credit.genres.length || credit.styles.length))
      throw new Error('Artist/release context cannot supply moods.');
    if (!publicCredits.has(credit.creditKey)) {
      // A fully validated dated release-context export may outlive a public
      // catalog credit. It contributes nothing to the new edition, while other
      // providers still require the exact current catalog scope.
      if (source === 'discogs') { counts.discogsSkippedCredits++; return; }
      throw new Error('Public classification does not match its bounded source policy.');
    }
    const target = byCredit.get(credit.creditKey) ?? { creditKey: credit.creditKey, genres: [], styles: [], moods: [], metadataEvidence: {} };
    let applied = false;
    // Inputs are processed in precedence order; each field keeps one truthful evidence scope.
    for (const field of fields) if (fieldAllowed(field) && credit[field].length && !target[field].length) {
      target[field] = [...credit[field]].sort(compare);
      target.metadataEvidence![field] = credit.metadataEvidence![field]; applied = true;
    }
    if (applied && !counted[source].has(credit.creditKey)) { counts[(source + 'Credits') as keyof typeof counts]++; counted[source].add(credit.creditKey); }
    target.metadataEvidence = canonicalDiscoverEvidence(target.metadataEvidence!);
    byCredit.set(credit.creditKey, target);
  };
  const wd = inputs.wikidata;
  if (wd) {
    if (wd.version !== 1 || wd.source !== 'wikidata' || wd.decision !== 'candidate' || wd.licence !== 'CC0-1.0' ||
        !Array.isArray(wd.credits) || wd.credits.length > 250000) throw new Error('Invalid Wikidata policy input.');
    // A direct exact public song classification takes precedence over release context.
    if (new Set(wd.credits.map(credit => credit.creditKey)).size !== wd.credits.length) throw new Error('Duplicate Wikidata credit.');
    for (const credit of wd.credits) accept(credit, 'wikidata', field => credit.metadataEvidence?.[field]?.basis === 'reviewed');
  }
  const discogs = inputs.discogs;
  if (discogs) {
    if (discogs.version !== 1 || discogs.source !== 'discogs-bulk' || discogs.scope !== 'release-context' ||
        discogs.decision !== 'candidate' || discogs.provenance.licence !== 'CC0-1.0' ||
        !/^[a-f0-9]{64}$/.test(discogs.provenance.sha256) || !Array.isArray(discogs.candidates) || discogs.candidates.length > 250000)
      throw new Error('Invalid Discogs policy input.');
    const seen = new Set<string>();
    for (const candidate of discogs.candidates) {
      const creditText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 500 && !/[\p{Cc}\p{Cs}]/u.test(value);
      const terms = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 40 && value.every(safeLabel) && new Set(value).size === value.length;
      if (!candidate || !creditText(candidate.artist) || !creditText(candidate.title) || !terms(candidate.genres) || !terms(candidate.styles) || !Array.isArray(candidate.support))
        throw new Error('Invalid or ambiguous Discogs release context.');
      const creditKey = songCreditKey(candidate);
      if (seen.has(creditKey) || candidate.scope !== 'release-context' || candidate.decision !== 'candidate' ||
          !candidate.support.length || candidate.support.length > 32 || candidate.support.some(row => !row ||
            !/^[1-9][0-9]{0,19}$/.test(row.releaseId) || !creditText(row.artistCredit) || !creditText(row.trackTitle) ||
            !terms(row.genres) || !terms(row.styles) || songCreditKey({ artist: row.artistCredit, title: row.trackTitle }) !== creditKey))
        throw new Error('Invalid or ambiguous Discogs release context.');
      seen.add(creditKey);
      const metadataEvidence: DiscoverEvidence = {};
      for (const field of ['genres', 'styles'] as const) if (candidate[field].length) {
        const ids = [...new Set(candidate.support.filter(row => row[field].length &&
          candidate[field].every(label => row[field].includes(label))).map(row => row.releaseId))].sort(compare).slice(0, 4);
        if (!ids.length) throw new Error('Discogs field lacks supporting release evidence.');
        metadataEvidence[field] = { source: 'discogs', basis: 'release-context', ids };
      }
      accept({ creditKey, genres: candidate.genres, styles: candidate.styles, moods: [], metadataEvidence }, 'discogs');
    }
  }
  if (wd) for (const credit of wd.credits) accept(credit, 'wikidata', field => credit.metadataEvidence?.[field]?.basis !== 'reviewed');
  const ab = inputs.acousticbrainz;
  if (ab) {
    if (ab.version !== 1 || ab.source !== 'acousticbrainz' || ab.decision !== 'candidate' || ab.licence !== 'CC0-1.0' ||
        !Array.isArray(ab.credits) || ab.credits.length > 250000) throw new Error('Invalid AcousticBrainz policy input.');
    for (const credit of ab.credits) accept(credit, 'acousticbrainz');
  }
  return { credits: [...byCredit.values()].sort((a, b) => compare(a.creditKey, b.creditKey)), counts };
}

/** Complete current public catalog, preserving independently reviewed facts and unknown classifications. */
export function buildEnrichedDiscover(input: { catalog: CurrentPublicCatalog; reviewed: DiscoverProjectionInput;
  generatedAt: string; wikidata?: WikidataCatalogResult; discogs?: DiscogsBulkResult; acousticbrainz?: AcousticCreditResult;
  artistReferences?: NonNullable<Parameters<typeof createDiscoverPublication>[0]['artistReferences']> }) {
  const { catalog, reviewed, generatedAt } = input;
  assertPerpetualDiscoverFacts(reviewed);
  if (catalog.version !== 1 || catalog.source !== 'karaoke-nerds-public-projection' || !/^[1-9]\d{0,18}$/.test(catalog.catalogRevision) ||
      !Array.isArray(catalog.records) || catalog.records.length > 250000 ||
      catalog.sourceDataSha256 !== sha(JSON.stringify({ catalogRevision: catalog.catalogRevision, records: catalog.records })))
    throw new Error('Current public catalog pin is invalid.');
  if (input.acousticbrainz && (input.acousticbrainz.catalogRevision !== catalog.catalogRevision ||
        input.acousticbrainz.catalogSourceDataSha256 !== catalog.sourceDataSha256) ||
      input.wikidata && 'catalogRevision' in input.wikidata && input.wikidata.catalogRevision !== catalog.catalogRevision ||
      input.wikidata && 'catalogSourceDataSha256' in input.wikidata && input.wikidata.catalogSourceDataSha256 !== catalog.sourceDataSha256)
    throw new Error('Classification input refers to a different current catalog.');
  const merged = mergePublicClassifications(catalog.records, input);
  const current = withCurrentDiscoverCatalog(reviewed, catalog.catalogRevision, catalog.records);
  const full = fullDiscoverProjection(current, merged.credits);
  if (input.artistReferences) full.artistReferences = input.artistReferences;
  const publication = createDiscoverPublication(full, reviewedDiscoverProjection(current), generatedAt);
  return { ...publication, classifications: merged.counts };
}

/** Frozen scheduled inputs may contain only explicitly perpetual facts; legacy omissions fail closed. */
export function assertPerpetualDiscoverFacts(input: DiscoverProjectionInput): void {
  if (!input || !Array.isArray(input.facts) || input.facts.some(fact => !fact || !Object.hasOwn(fact, 'rightsUntil') || fact.rightsUntil !== null))
    throw new Error('Frozen Discover facts must explicitly declare perpetual rights. Re-export reviewed inputs.');
}
