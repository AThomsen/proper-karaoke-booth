import { isOperatorEntrypoint } from './operator-entrypoint';
/** Operator-only public catalog runner. It never installs data or changes a database. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validRevision } from './enrichment-model';
import { classifyWikidataGenres, createWikidataQueryClient, enrichWikidataCatalog, wikidataArtistKey,
  WikidataCooldownError, WikidataQueryError, WIKIDATA_ENDPOINT, WIKIDATA_LICENCE,
  type WikidataCatalogResult, type WikidataQueryClient, type WikidataQueryEvidence } from './wikidata-catalog';

const DATA = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');
const MAX_INPUT = 64 * 1024 * 1024;
const MAX_OUTPUT = 128 * 1024 * 1024;
const MAX_ROWS = 250_000;
const SHA = /^[0-9a-f]{64}$/;
const QID = /^Q[1-9][0-9]{0,14}$/;
const MBID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export type WikidataInputCounts = { inputRows: number; acceptedRows: number; normalizedRows: number; skippedRows: number;
  skippedInvalidRow: number; skippedUnsupportedFields: number; skippedControls: number; skippedEmpty: number; skippedTooLong: number };
export type PreparedWikidataCatalog = { catalogRevision: string; sourceDataSha256: string; counts: WikidataInputCounts;
  records: { artist: string; title: string }[] };

/** Discard an unsupported row rather than changing its credit or aborting all other public rows. */
export function preparePublicWikidataCatalog(value: unknown): PreparedWikidataCatalog {
  if (!object(value) || value.version !== 1 || value.source !== 'karaoke-nerds-public-projection' ||
      typeof value.catalogRevision !== 'string' || !validRevision.test(value.catalogRevision) ||
      typeof value.sourceDataSha256 !== 'string' || !SHA.test(value.sourceDataSha256) ||
      !Array.isArray(value.records) || value.records.length < 1 || value.records.length > MAX_ROWS ||
      hash(JSON.stringify({ catalogRevision: value.catalogRevision, records: value.records })) !== value.sourceDataSha256)
    throw new Error('Invalid or changed public catalog snapshot.');
  const counts: WikidataInputCounts = { inputRows: value.records.length, acceptedRows: 0, normalizedRows: 0, skippedRows: 0,
    skippedInvalidRow: 0, skippedUnsupportedFields: 0, skippedControls: 0, skippedEmpty: 0, skippedTooLong: 0 };
  const records: { artist: string; title: string }[] = [];
  const skip = (reason: 'skippedInvalidRow' | 'skippedUnsupportedFields' | 'skippedControls' | 'skippedEmpty' | 'skippedTooLong') => { counts.skippedRows++; counts[reason]++; };
  for (const row of value.records) {
    if (!object(row) || typeof row.artist !== 'string' || typeof row.title !== 'string') { skip('skippedInvalidRow'); continue; }
    if (Object.keys(row).some(key => !['youtubeId', 'title', 'artist', 'brandCode'].includes(key))) { skip('skippedUnsupportedFields'); continue; }
    const clean = (name: string) => name.normalize('NFC').replace(/\s+/gu, ' ').trim();
    const artist = clean(row.artist), title = clean(row.title);
    if (/[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(artist + title)) { skip('skippedControls'); continue; }
    if (!artist || !title) { skip('skippedEmpty'); continue; }
    if (artist.length > 500 || title.length > 500) { skip('skippedTooLong'); continue; }
    if (artist !== row.artist || title !== row.title) counts.normalizedRows++;
    records.push({ artist, title }); counts.acceptedRows++;
  }
  if (!records.length) throw new Error('No supported public catalog credits remain.');
  return { catalogRevision: value.catalogRevision, sourceDataSha256: value.sourceDataSha256, records, counts };
}

export type SupplementalArtistReference = { artist: string; genres: string[]; styles?: string[];
  metadataEvidence: { genres?: { basis: 'artist-fallback'; source: 'wikidata'; ids: string[] };
    styles?: { basis: 'artist-fallback'; source: 'wikidata'; ids: string[] } } };

/** For artistReferences INSIDE existing v1 Discover parts, not a new public index.
 * Root/sharder owns bounded part placement and reviewed promotion. No song identity is asserted.
 */
export function wikidataArtistFallbackReferences(result: WikidataCatalogResult): SupplementalArtistReference[] {
  if (result.source !== 'wikidata' || result.decision !== 'candidate' || result.licence !== 'CC0-1.0' || result.artistReferences.length > 100_000)
    throw new Error('Invalid bounded Wikidata artist candidates.');
  const seen = new Set<string>(), output: SupplementalArtistReference[] = [];
  for (const ref of result.artistReferences) {
    if (typeof ref.artist !== 'string' || !ref.artist.trim() || ref.artist.length > 500 || /[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(ref.artist) ||
        ref.artistKey !== wikidataArtistKey(ref.artist) || !QID.test(ref.qid) || !MBID.test(ref.musicBrainzArtistId) || seen.has(ref.artistKey))
      throw new Error('Invalid or ambiguous public artist reference.');
    seen.add(ref.artistKey);
    const labels = classifyWikidataGenres(ref.genres, result.genreGraph);
    if (!labels.genres.length && !labels.styles.length) continue;
    const evidence = { basis: 'artist-fallback' as const, source: 'wikidata' as const, ids: [ref.qid] };
    output.push({ artist: ref.artist, genres: labels.genres, ...(labels.styles.length ? { styles: labels.styles } : {}),
      metadataEvidence: { ...(labels.genres.length ? { genres: evidence } : {}), ...(labels.styles.length ? { styles: evidence } : {}) } });
  }
  return output.sort((a, b) => wikidataArtistKey(a.artist).localeCompare(wikidataArtistKey(b.artist), 'en'));
}

export type WikidataRunProgress = { phase: 'input' | 'artist' | 'direct-song' | 'genre' | 'cooldown' | 'complete';
  inputRows?: number; acceptedRows?: number; skippedRows?: number; batchesStarted: number; batchesCompleted: number;
  cachedBatches: number; successfulNetworkBatches: number; classifiedCredits?: number; matchedArtists?: number; outputBytes?: number;
  observedArtists?: number; unobservedArtists?: number; providerCoverage?: 'complete' | 'partial';
  reason?: 'cooldown' | 'http' | 'network' | 'timeout'; status?: number; retryAfterMs?: number; failures?: number; waitedMs?: number };
export type WikidataPublicRun = WikidataCatalogResult & { catalogRevision: string; catalogSourceDataSha256: string;
  inputFileSha256: string; inputCleanup: WikidataInputCounts; directSongs: boolean; supplementalArtistReferences: SupplementalArtistReference[] };
type CompactCreditEvidence = Omit<WikidataPublicRun['evidence'][number], 'queryEvidence'> & { queryEvidenceRefs: string[] };
export type CompactWikidataOperatorResult = Omit<WikidataPublicRun, 'evidence'> & { evidenceRepresentation: 'deduplicated-v1';
  queryEvidenceDictionary: Record<string, WikidataQueryEvidence>; evidence: CompactCreditEvidence[] };

/** Dictionary IDs hash the full evidence object in this fixed alphabetical key order. */
function canonicalOperatorQueryEvidence(value: unknown): WikidataQueryEvidence {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'endpoint,licence,licenceUrl,observedAt,querySha256' ||
      value.endpoint !== WIKIDATA_ENDPOINT || value.licence !== 'CC0-1.0' || value.licenceUrl !== WIKIDATA_LICENCE ||
      typeof value.querySha256 !== 'string' || !SHA.test(value.querySha256) || typeof value.observedAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observedAt) || !Number.isFinite(Date.parse(value.observedAt)) ||
      new Date(value.observedAt).toISOString() !== value.observedAt) throw new Error('Invalid operator query provenance.');
  return { endpoint: WIKIDATA_ENDPOINT, licence: 'CC0-1.0', licenceUrl: WIKIDATA_LICENCE,
    observedAt: value.observedAt, querySha256: value.querySha256 };
}
function operatorResultHeader(value: unknown): asserts value is Record<string, unknown> & { evidence: Record<string, unknown>[] } {
  if (!object(value) || value.version !== 1 || value.source !== 'wikidata' || value.decision !== 'candidate' || value.licence !== 'CC0-1.0' ||
      !Array.isArray(value.evidence) || value.evidence.length > MAX_ROWS || value.evidence.some(row => !object(row)))
    throw new Error('Invalid bounded operator evidence result.');
}
/** Only the private on-disk representation changes. The returned candidate stays fully expanded. */
export function encodeWikidataOperatorResult(value: WikidataPublicRun): CompactWikidataOperatorResult {
  operatorResultHeader(value);
  const dictionary: Record<string, WikidataQueryEvidence> = {}, memo = new WeakMap<object, string>();
  const evidence = value.evidence.map(row => {
    if (!Array.isArray(row.queryEvidence) || row.queryEvidence.length > 4096) throw new Error('Invalid bounded operator evidence list.');
    const { queryEvidence, ...rest } = row;
    const queryEvidenceRefs = queryEvidence.map(proof => {
      const prior = object(proof) && memo.get(proof); if (prior) return prior;
      const canonical = canonicalOperatorQueryEvidence(proof), key = hash(JSON.stringify(canonical));
      dictionary[key] = canonical; if (object(proof)) memo.set(proof, key); return key;
    });
    return { ...rest, queryEvidenceRefs };
  });
  return { ...value, evidenceRepresentation: 'deduplicated-v1',
    queryEvidenceDictionary: Object.fromEntries(Object.entries(dictionary).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), evidence } as CompactWikidataOperatorResult;
}
/** Reads both historical expanded operator results and the lossless dictionary form.
 * This verifies provenance encoding; normal build/source validation still applies.
 */
export function decodeWikidataOperatorResult(value: unknown): WikidataPublicRun {
  operatorResultHeader(value);
  if (value.evidenceRepresentation === undefined) {
    if (value.queryEvidenceDictionary !== undefined) throw new Error('Missing operator evidence representation.');
    const evidence = value.evidence.map(row => {
      if (row.queryEvidenceRefs !== undefined || !Array.isArray(row.queryEvidence) || row.queryEvidence.length > 4096) throw new Error('Invalid historical operator evidence.');
      return { ...row, queryEvidence: row.queryEvidence.map(canonicalOperatorQueryEvidence) };
    });
    return { ...value, evidence } as unknown as WikidataPublicRun;
  }
  if (value.evidenceRepresentation !== 'deduplicated-v1' || !object(value.queryEvidenceDictionary) || Object.keys(value.queryEvidenceDictionary).length > 100_000)
    throw new Error('Unsupported operator evidence representation.');
  const dictionary = new Map<string, WikidataQueryEvidence>(), used = new Set<string>();
  for (const [key, proof] of Object.entries(value.queryEvidenceDictionary)) {
    const canonical = canonicalOperatorQueryEvidence(proof);
    if (!SHA.test(key) || hash(JSON.stringify(canonical)) !== key) throw new Error('Operator provenance dictionary hash mismatch.');
    dictionary.set(key, canonical);
  }
  const evidence = value.evidence.map(row => {
    if (row.queryEvidence !== undefined || !Array.isArray(row.queryEvidenceRefs) || row.queryEvidenceRefs.length > 4096) throw new Error('Invalid compact operator evidence.');
    const { queryEvidenceRefs, ...rest } = row;
    const queryEvidence = queryEvidenceRefs.map(key => {
      if (typeof key !== 'string' || !dictionary.has(key)) throw new Error('Unknown operator provenance reference.');
      used.add(key); return dictionary.get(key)!;
    });
    return { ...rest, queryEvidence };
  });
  if (used.size !== dictionary.size) throw new Error('Unreferenced operator provenance dictionary entry.');
  const { evidenceRepresentation: _representation, queryEvidenceDictionary: _dictionary, ...rest } = value;
  return { ...rest, evidence } as unknown as WikidataPublicRun;
}
export type WikidataRunOptions = { inputFile: string; cacheDirectory: string; outputFile: string; directSongs?: boolean;
  client?: WikidataQueryClient; onProgress?: (counts: WikidataRunProgress) => void;
  now?: () => number; sleep?: (milliseconds: number) => Promise<void>; maxWaitMs?: number; maxFailuresPerQuery?: number;
  maxArtistBatches?: number; maxNetworkArtistBatches?: number };

export async function readPreparedPublicWikidataCatalog(inputFile: string) {
  const info = await lstat(inputFile);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INPUT || info.size < 1) throw new Error('Invalid bounded public input file.');
  const handle = await open(inputFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev || current.size > MAX_INPUT) throw new Error('Public input changed.');
    const bytes = await handle.readFile(), after = await handle.stat();
    if (bytes.length > MAX_INPUT || bytes.length !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('Public input changed.');
    return { prepared: preparePublicWikidataCatalog(JSON.parse(bytes.toString('utf8'))), inputFileSha256: hash(bytes) };
  } finally { await handle.close(); }
}

export async function runPublicWikidataCatalog(options: WikidataRunOptions): Promise<WikidataPublicRun> {
  const clock = options.now ?? Date.now, sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const maxWait = options.maxWaitMs ?? 15 * 60_000, maxFailures = options.maxFailuresPerQuery ?? 3;
  if (!Number.isSafeInteger(maxWait) || maxWait < 0 || maxWait > 15 * 60_000 || !Number.isSafeInteger(maxFailures) || maxFailures < 1 || maxFailures > 3)
    throw new Error('Invalid bounded Wikidata retry limits.');
  let waitedMs = 0;
  if (![options.inputFile, options.cacheDirectory, options.outputFile].every(isAbsolute) || resolve(options.inputFile) === resolve(options.outputFile))
    throw new Error('Use distinct absolute public input/cache/output paths.');
  try { await lstat(options.outputFile); throw new Error('Wikidata output already exists.'); }
  catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
  const { prepared, inputFileSha256 } = await readPreparedPublicWikidataCatalog(options.inputFile);
  const counters = { batchesStarted: 0, batchesCompleted: 0, cachedBatches: 0, successfulNetworkBatches: 0 };
  options.onProgress?.({ phase: 'input', ...counters, inputRows: prepared.counts.inputRows,
    acceptedRows: prepared.counts.acceptedRows, skippedRows: prepared.counts.skippedRows });
  const provider = options.client ?? createWikidataQueryClient({ cacheDirectory: options.cacheDirectory });
  const client: WikidataQueryClient = { async query(query) {
    const phase = query.includes('SELECT DISTINCT ?genre ?node') ? 'genre' : query.includes('SELECT DISTINCT ?requested ?artist ?work') ? 'direct-song' : 'artist';
    counters.batchesStarted++; options.onProgress?.({ phase, ...counters });
    let value, failures = 0;
    for (;;) {
      try { value = await provider.query(query); break; }
      catch (error) {
        if (!(error instanceof WikidataCooldownError)) throw error;
        failures++;
        const delay = Math.max(0, Date.parse(error.retryAt) - clock());
        if (!Number.isFinite(delay) || failures >= maxFailures || delay > maxWait - waitedMs) throw error;
        options.onProgress?.({ phase: 'cooldown', ...counters, reason: error.reason, ...(error.status === undefined ? {} : { status: error.status }),
          retryAfterMs: delay, failures, waitedMs });
        const began = clock(); let remaining = delay;
        while (remaining > 0) { await sleep(Math.min(remaining, 60_000)); remaining = Math.max(0, delay - (clock() - began)); }
        waitedMs += Math.max(delay, clock() - began);
      }
    }
    counters.batchesCompleted++;
    if (value.cached) counters.cachedBatches++; else counters.successfulNetworkBatches++;
    options.onProgress?.({ phase, ...counters }); return value;
  }, ...(provider.lookup ? { async lookup(query: string) {
    const value = await provider.lookup!(query);
    counters.batchesStarted++; counters.batchesCompleted++; counters.cachedBatches++;
    options.onProgress?.({ phase: 'artist', ...counters }); return value;
  } } : {}),
    ...(provider.artistObservations ? { artistObservations: provider.artistObservations.bind(provider) } : {}),
    ...(provider.rememberArtists ? { rememberArtists: provider.rememberArtists.bind(provider) } : {}) };
  const result = await enrichWikidataCatalog(prepared.records, { client, directSongs: options.directSongs === true,
    maxArtistBatches: options.maxArtistBatches, maxNetworkArtistBatches: options.maxNetworkArtistBatches });
  const output: WikidataPublicRun = { ...result, catalogRevision: prepared.catalogRevision, catalogSourceDataSha256: prepared.sourceDataSha256,
    inputFileSha256, inputCleanup: prepared.counts, directSongs: options.directSongs === true,
    supplementalArtistReferences: wikidataArtistFallbackReferences(result) };
  const bytes = Buffer.from(JSON.stringify(encodeWikidataOperatorResult(output)) + '\n');
  if (bytes.length > MAX_OUTPUT) throw new Error('Wikidata result exceeds its 128 MiB operator-output bound.');
  await writeFile(options.outputFile, bytes, { flag: 'wx', mode: 0o600 });
  options.onProgress?.({ phase: 'complete', ...counters, classifiedCredits: result.counts.classifiedCredits,
    matchedArtists: result.counts.matchedArtists, outputBytes: bytes.length, observedArtists: result.counts.observedArtists,
    unobservedArtists: result.counts.unobservedArtists, providerCoverage: result.providerCoverage.mode });
  return output;
}

async function main() {
  const paths = { inputFile: join(DATA, 'current-catalog.json'), cacheDirectory: join(DATA, 'wikidata-cache'),
    outputFile: join(DATA, 'wikidata-artist-fallback-result.json') };
  let directSongs = false, inspectInput = false, maxArtistBatches = 1600, maxNetworkArtistBatches = 60;
  const args = process.argv.slice(2);
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (arg === '--direct-songs') directSongs = true;
    else if (arg === '--inspect-input') inspectInput = true;
    else if (arg === '--max-artist-batches' || arg === '--max-network-artist-batches') {
      const value = args[++at];
      if (!value || !/^\d{1,4}$/.test(value)) throw new Error('Invalid public artist batch budget.');
      if (arg === '--max-artist-batches') maxArtistBatches = Number(value); else maxNetworkArtistBatches = Number(value);
    }
    else if (['--input', '--cache-directory', '--output'].includes(arg) && args[at + 1] && !args[at + 1].startsWith('--')) {
      const key = arg === '--input' ? 'inputFile' : arg === '--output' ? 'outputFile' : 'cacheDirectory'; paths[key] = resolve(args[++at]);
    } else throw new Error('Invalid public Wikidata runner arguments.');
  }
  if (inspectInput) {
    const { prepared } = await readPreparedPublicWikidataCatalog(paths.inputFile);
    console.log(JSON.stringify({ phase: 'input', ...prepared.counts })); return;
  }
  await runPublicWikidataCatalog({ ...paths, directSongs, maxArtistBatches, maxNetworkArtistBatches, onProgress: counts => console.error(JSON.stringify(counts)) });
}

if (isOperatorEntrypoint(import.meta.url, 'wikidata-catalog-run')) void main().catch(error => {
  console.error(JSON.stringify(error instanceof WikidataCooldownError ? { phase: 'cooldown', reason: error.reason,
    ...(error.status === undefined ? {} : { status: error.status }), retryAfterMs: Math.max(0, Date.parse(error.retryAt) - Date.now()) } :
    error instanceof WikidataQueryError ? { phase: 'failed', reason: error.reason, ...(error.status === undefined ? {} : { status: error.status }) } :
    { phase: 'failed', code: 'WIKIDATA_PUBLIC_RUN_FAILED' })); process.exitCode = 1;
});
