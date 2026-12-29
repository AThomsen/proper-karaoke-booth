import { isOperatorEntrypoint } from './operator-entrypoint';
/** Public recording mood candidates. No audio, accounts, database or identity promotion. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mbid, parseManifest, songCreditKey, type EnrichmentRecord, type Manifest } from './enrichment-model';
import { recordingFeatures } from './prepare-recording-features';
import { readPreparedPublicWikidataCatalog } from './wikidata-catalog-run';
import type { ReviewedCreditClassification } from './discover-projection';

export const ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT = 'https://acousticbrainz.org/api/v1/high-level';
const LICENCE_URL = 'https://creativecommons.org/publicdomain/zero/1.0/';
const UA = 'TheProperVolume-KaraBooth-Catalog/1.4.0 (+https://thepropervolume.com/)';
const MAX_RESPONSE = 2 * 1024 * 1024, DAY = 86_400_000;
const SHA = /^[0-9a-f]{64}$/;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const missing = (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
const iso = (value: number) => new Date(value).toISOString();
const validTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value;
const publicText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 500 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(value);
type Mood = { value: string; probability: number };
export type AcousticHigh = Record<string, { '0'?: { highlevel: Record<string, Mood> } }>;
export type AcousticQueryEvidence = { querySha256: string; responseSha256: string; observedAt: string;
  endpoint: typeof ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT; licence: 'CC0-1.0'; licenceUrl: string };
export type AcousticQueryResult = AcousticQueryEvidence & { high: AcousticHigh; cached: boolean };
export type AcousticQueryClient = { query(ids: readonly string[]): Promise<AcousticQueryResult>;
  /** Validated fresh-cache lookup only. This method never sends a network request. */
  lookup?(ids: readonly string[]): Promise<AcousticQueryResult> };
export class AcousticBrainzCacheMiss extends Error {
  constructor() { super('No fresh validated public batch cache is available.'); this.name = 'AcousticBrainzCacheMiss'; }
}
export class AcousticBrainzError extends Error {
  constructor(readonly reason: 'cooldown' | 'http' | 'network' | 'timeout' | 'schema' | 'storage',
    readonly retryAt?: string, readonly status?: number,
    readonly detail?: 'top-level' | 'mbid-mapping' | 'record-offset' | 'highlevel' | 'mood' | 'content-type-size' | 'json-or-shape') {
    super('AcousticBrainz public query failed.'); this.name = 'AcousticBrainzError';
  }
}
export type AcousticClientOptions = { cacheDirectory: string; fetch?: typeof globalThis.fetch; now?: () => number;
  sleep?: (ms: number) => Promise<void>; intervalMs?: number; timeoutMs?: number; failureCooldownMs?: number; cacheTtlMs?: number };

/** Only requested MBIDs and source mood value/probability are retained; metadata and other models are discarded. */
export function normalizeAcousticHigh(value: unknown, ids: readonly string[]): AcousticHigh {
  // Official bulk API includes mbid_mapping for caller-to-normalized IDs:
  // https://acousticbrainz.readthedocs.io/api.html#get--api-v1-high-level
  // Inputs here are already normalized: only an empty or identity mapping is valid.
  if (!object(value) || Object.keys(value).length > ids.length + 1 ||
      Object.keys(value).some(id => id !== 'mbid_mapping' && !ids.includes(id))) throw new AcousticBrainzError('schema', undefined, undefined, 'top-level');
  if (value.mbid_mapping !== undefined && (!object(value.mbid_mapping) || Object.keys(value.mbid_mapping).length > ids.length ||
      Object.entries(value.mbid_mapping).some(([from, to]) => !ids.includes(from) || to !== from)))
    throw new AcousticBrainzError('schema', undefined, undefined, 'mbid-mapping');
  const output: AcousticHigh = {};
  for (const [id, entry] of Object.entries(value)) {
    if (id === 'mbid_mapping') continue;
    if (!object(entry) || Object.keys(entry).length > 256 || Object.keys(entry).some(key => !/^(?:0|[1-9][0-9]{0,3})$/.test(key))) throw new AcousticBrainzError('schema', undefined, undefined, 'record-offset');
    output[id] = {};
    if (entry['0'] === undefined) continue;
    if (!object(entry['0']) || !object(entry['0'].highlevel) || Object.keys(entry['0'].highlevel).length > 128) throw new AcousticBrainzError('schema', undefined, undefined, 'highlevel');
    const highlevel: Record<string, Mood> = {};
    for (const [name, item] of Object.entries(entry['0'].highlevel)) {
      if (!name.startsWith('mood_')) continue;
      if (!/^mood_[a-z_]{1,80}$/.test(name) || !object(item) || typeof item.value !== 'string' || !/^[a-z][a-z_]{0,79}$/.test(item.value) ||
          typeof item.probability !== 'number' || !Number.isFinite(item.probability) || item.probability < 0 || item.probability > 1) throw new AcousticBrainzError('schema', undefined, undefined, 'mood');
      highlevel[name] = { value: item.value, probability: item.probability };
    }
    output[id] = { '0': { highlevel } };
  }
  return output;
}

async function boundedFile(file: string, limit: number, privateMode = false): Promise<Buffer> {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > limit ||
      privateMode && process.platform !== 'win32' && (before.mode & 0o077) !== 0) throw new AcousticBrainzError('storage');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev || info.size !== before.size ||
        privateMode && process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new AcousticBrainzError('storage');
    const bytes = await handle.readFile(), after = await handle.stat();
    if (bytes.length !== before.size || bytes.length > limit || after.mtimeMs !== before.mtimeMs) throw new AcousticBrainzError('storage');
    return bytes;
  } finally { await handle.close(); }
}
async function privateJSON(file: string, limit: number): Promise<unknown | undefined> {
  try { return JSON.parse((await boundedFile(file, limit, true)).toString('utf8')); }
  catch (error) { if (missing(error)) return undefined; throw new AcousticBrainzError('storage'); }
}
async function atomicJSON(directory: string, name: string, value: unknown) {
  const pending = join(directory, '.' + name + '.' + randomUUID() + '.tmp');
  const handle = await open(pending, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try { await rename(pending, join(directory, name)); }
  catch (error) { await unlink(pending).catch(() => {}); throw error; }
}
const lanes = new WeakMap<typeof globalThis.fetch, { tail: Promise<unknown>; next: number; blocked: number }>();
export function createAcousticBrainzClient(options: AcousticClientOptions): AcousticQueryClient {
  if (!isAbsolute(options.cacheDirectory) || /[\p{Cc}\p{Cs}]/u.test(options.cacheDirectory)) throw new Error('Use an absolute public query cache directory.');
  const directory = resolve(options.cacheDirectory), fetcher = options.fetch ?? globalThis.fetch, clock = options.now ?? Date.now;
  const pace = options.now ?? (() => performance.now()), sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const interval = options.intervalMs ?? 1200, timeout = options.timeoutMs ?? 30_000;
  const cooldown = options.failureCooldownMs ?? 60_000, ttl = options.cacheTtlMs ?? 30 * DAY;
  if (!Number.isSafeInteger(interval) || interval < 1200 || interval > 60_000 || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30_000 ||
      !Number.isSafeInteger(cooldown) || cooldown < 1000 || cooldown > DAY || !Number.isSafeInteger(ttl) || ttl < 3_600_000 || ttl > 90 * DAY)
    throw new Error('Invalid AcousticBrainz request bounds.');
  const lane = lanes.get(fetcher) ?? { tail: Promise.resolve(), next: 0, blocked: 0 }; lanes.set(fetcher, lane);
  const ready = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 }); const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.mode & 0o077) !== 0 ||
        process.getuid && info.uid !== process.getuid()) throw new AcousticBrainzError('storage');
  })();
  async function execute(input: readonly string[], cacheOnly = false): Promise<AcousticQueryResult> {
    if (!input.length || input.length > 12 || input.some(id => !mbid.test(id)) || new Set(input).size !== input.length) throw new AcousticBrainzError('schema');
    const ids = [...input].sort(); const url = new URL(ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT);
    url.searchParams.set('recording_ids', ids.join(';')); const querySha256 = hash(url.href);
    await ready;
    const prior = await privateJSON(join(directory, querySha256 + '.json'), MAX_RESPONSE);
    if (prior !== undefined) {
      if (!object(prior) || Object.keys(prior).sort().join(',') !== 'endpoint,high,ids,licence,licenceUrl,observedAt,querySha256,responseSha256,version' ||
          prior.version !== 1 || prior.endpoint !== ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT || prior.querySha256 !== querySha256 ||
          prior.licence !== 'CC0-1.0' || prior.licenceUrl !== LICENCE_URL || !validTime(prior.observedAt) ||
          JSON.stringify(prior.ids) !== JSON.stringify(ids) || prior.responseSha256 !== hash(JSON.stringify(prior.high))) throw new AcousticBrainzError('storage');
      const high = normalizeAcousticHigh(prior.high, ids);
      if (JSON.stringify(high) !== JSON.stringify(prior.high)) throw new AcousticBrainzError('storage');
      const age = clock() - Date.parse(prior.observedAt);
      if (age >= 0 && age < ttl) return { querySha256, responseSha256: String(prior.responseSha256), observedAt: prior.observedAt,
        endpoint: ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT, licence: 'CC0-1.0', licenceUrl: LICENCE_URL, high, cached: true };
    }
    if (cacheOnly) throw new AcousticBrainzCacheMiss();
    const block = await privateJSON(join(directory, 'cooldown-v1.json'), 4096);
    if (block !== undefined) {
      if (!object(block) || block.version !== 1 || !Number.isSafeInteger(block.until) || Number(block.until) < 0) throw new AcousticBrainzError('storage');
      lane.blocked = Math.max(lane.blocked, Number(block.until));
    }
    if (lane.blocked > clock()) throw new AcousticBrainzError('cooldown', iso(lane.blocked));
    if (lane.next > pace()) await sleep(lane.next - pace()); lane.next = pace() + interval;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeout);
    let until = clock() + cooldown, stage: 'network' | 'schema' | 'storage' = 'network';
    try {
      const result = await fetcher(url, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: abort.signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      if (result.status !== 200) {
        const retry = result.headers.get('retry-after');
        const at = retry && /^\d{1,12}$/.test(retry) ? clock() + Number(retry) * 1000 : retry ? Date.parse(retry) : NaN;
        if (Number.isFinite(at)) until = Math.max(until, Math.min(8_640_000_000_000_000, at));
        await result.body?.cancel();
        throw new AcousticBrainzError('http', result.status === 429 || result.status >= 500 ? iso(Math.ceil(until)) : undefined, result.status);
      }
      stage = 'schema';
      if (!/^application\/json(?:;|$)/i.test(result.headers.get('content-type') ?? '') || Number(result.headers.get('content-length') ?? 0) > MAX_RESPONSE || !result.body)
        throw new AcousticBrainzError('schema', undefined, undefined, 'content-type-size');
      const reader = result.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
      try { for (;;) { const part = await reader.read(); if (part.done) break; length += part.value.length;
        if (length > MAX_RESPONSE) throw new AcousticBrainzError('schema'); chunks.push(part.value); } }
      finally { await reader.cancel().catch(() => {}); }
      const high = normalizeAcousticHigh(JSON.parse(Buffer.concat(chunks, length).toString('utf8')), ids);
      const evidence: AcousticQueryEvidence = { querySha256, responseSha256: hash(JSON.stringify(high)), observedAt: iso(clock()),
        endpoint: ACOUSTICBRAINZ_HIGH_LEVEL_ENDPOINT, licence: 'CC0-1.0', licenceUrl: LICENCE_URL };
      stage = 'storage'; await atomicJSON(directory, querySha256 + '.json', { version: 1, ...evidence, ids, high });
      return { ...evidence, high, cached: false };
    } catch (error) {
      const timedOut = abort.signal.aborted; abort.abort();
      const failure = error instanceof AcousticBrainzError ? error : new AcousticBrainzError(timedOut ? 'timeout' : stage,
        stage === 'network' || timedOut ? iso(Math.ceil(until)) : undefined, undefined, stage === 'schema' && !timedOut ? 'json-or-shape' : undefined);
      if (failure.retryAt) {
        lane.blocked = Math.max(lane.blocked, Date.parse(failure.retryAt));
        await atomicJSON(directory, 'cooldown-v1.json', { version: 1, until: lane.blocked });
      }
      throw failure;
    } finally { clearTimeout(timer); }
  }
  const enqueue = (ids: readonly string[], cacheOnly = false) => {
    const task = lane.tail.then(() => execute(ids, cacheOnly)); lane.tail = task.catch(() => {}); return task;
  };
  return { query: ids => enqueue(ids), lookup: ids => enqueue(ids, true) };
}

export function selectPublicAcousticRecordings(catalog: readonly { artist: string; title: string }[], source: Manifest) {
  if (source.source !== 'musicbrainz') throw new Error('Use a validated public MusicBrainz manifest.');
  const groups = new Map<string, EnrichmentRecord[]>();
  for (const row of source.records) { const key = songCreditKey(row), list = groups.get(key) ?? []; list.push(row); groups.set(key, list); }
  const keys = [...new Set(catalog.map(songCreditKey))].sort(), records: EnrichmentRecord[] = [];
  let ambiguousCredits = 0, unmatchedCredits = 0, unsupportedCredits = 0;
  for (const key of keys) {
    const matches = groups.get(key);
    if (!matches) { unmatchedCredits++; continue; }
    if (matches.length !== 1) { ambiguousCredits++; continue; }
    if (!publicText(matches[0].artist) || !publicText(matches[0].title)) { unsupportedCredits++; continue; }
    records.push({ id: matches[0].id, artist: matches[0].artist, title: matches[0].title });
  }
  return { records, counts: { inputCredits: catalog.length, uniqueCredits: keys.length, matchedCredits: records.length,
    ambiguousCredits, unmatchedCredits, unsupportedCredits } };
}
export type AcousticCatalogResult = { version: 1; source: 'acousticbrainz'; decision: 'candidate'; licence: 'CC0-1.0';
  licenceUrl: string; catalogRevision: string; catalogSourceDataSha256: string;
  sourceMusicBrainz: { sha256: string; dataset: string; observedAt: string };
  providerCoverage: { mode: 'complete' | 'partial'; selectedRecordings: number; queriedRecordings: number; unobservedRecordings: number;
    completedBatches: number; cacheMissBatches: number; budgetSkippedBatches: number; cacheOnly: boolean; maxNetworkBatches: number };
  credits: ReviewedCreditClassification[]; evidence: { creditKey: string; mbid: string; moods: { label: string; probability: number }[];
    querySha256: string; observedAt: string }[]; queries: AcousticQueryEvidence[];
  counts: { inputCredits: number; uniqueCredits: number; matchedCredits: number; ambiguousCredits: number; unmatchedCredits: number;
    unsupportedCredits: number; queriedRecordings: number; unobservedCredits: number; classifiedCredits: number; noPositiveMoodCredits: number; cachedBatches: number; networkBatches: number } };
export type AcousticProgress = { phase: 'input' | 'batch' | 'cooldown' | 'complete'; matchedCredits?: number; ambiguousCredits?: number;
  unmatchedCredits?: number; batchesCompleted: number; cachedBatches: number; networkBatches: number; classifiedCredits?: number;
  reason?: AcousticBrainzError['reason']; status?: number; retryAfterMs?: number; failures?: number;
  queriedRecordings?: number; unobservedRecordings?: number; providerCoverage?: 'complete' | 'partial' };
export type AcousticRunOptions = { inputFile: string; musicBrainzFile: string; musicBrainzSha256: string; cacheDirectory: string; outputFile: string;
  client?: AcousticQueryClient; onProgress?: (value: AcousticProgress) => void; now?: () => number; sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number; maxFailuresPerQuery?: number; cacheOnly?: boolean; maxNetworkBatches?: number; maxBatches?: number };

export async function runPublicAcousticBrainzCatalog(options: AcousticRunOptions): Promise<AcousticCatalogResult> {
  const maxNetwork = options.maxNetworkBatches ?? 60, maxBatches = options.maxBatches ?? 20_834;
  if (!Number.isSafeInteger(maxNetwork) || maxNetwork < 0 || maxNetwork > 20_834 || !Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 20_834)
    throw new Error('Invalid bounded public batch budget.');
  if (![options.inputFile, options.musicBrainzFile, options.cacheDirectory, options.outputFile].every(isAbsolute) || !SHA.test(options.musicBrainzSha256) ||
      [resolve(options.inputFile), resolve(options.musicBrainzFile)].includes(resolve(options.outputFile))) throw new Error('Use distinct absolute public input/output paths and a pinned MusicBrainz SHA.');
  try { await lstat(options.outputFile); throw new Error('AcousticBrainz output already exists.'); } catch (error) { if (!missing(error)) throw error; }
  const mbBytes = await boundedFile(options.musicBrainzFile, 128 * 1024 * 1024);
  if (hash(mbBytes) !== options.musicBrainzSha256) throw new Error('Frozen public MusicBrainz input SHA changed.');
  const { manifest } = parseManifest(mbBytes);
  const { prepared } = await readPreparedPublicWikidataCatalog(options.inputFile);
  const selected = selectPublicAcousticRecordings(prepared.records, manifest);
  const counters = { batchesCompleted: 0, cachedBatches: 0, networkBatches: 0 };
  options.onProgress?.({ phase: 'input', ...counters, matchedCredits: selected.counts.matchedCredits,
    ambiguousCredits: selected.counts.ambiguousCredits, unmatchedCredits: selected.counts.unmatchedCredits });
  const client = options.client ?? createAcousticBrainzClient({ cacheDirectory: options.cacheDirectory });
  if (!client.lookup && (options.cacheOnly || maxNetwork === 0)) throw new Error('Validated cache-only lookup is unavailable.');
  const clock = options.now ?? Date.now, sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const maxWait = options.maxWaitMs ?? 15 * 60_000, maxFailures = options.maxFailuresPerQuery ?? 3;
  if (!Number.isSafeInteger(maxWait) || maxWait < 0 || maxWait > 900_000 || !Number.isSafeInteger(maxFailures) || maxFailures < 1 || maxFailures > 3) throw new Error('Invalid bounded retry limits.');
  let waited = 0, queriedRecordings = 0, cacheMissBatches = 0, budgetSkippedBatches = 0;
  const credits: ReviewedCreditClassification[] = [], evidence: AcousticCatalogResult['evidence'] = [], queries: AcousticQueryEvidence[] = [];
  for (let at = 0; at < Math.min(selected.records.length, maxBatches * 12); at += 12) {
    const batch = selected.records.slice(at, at + 12); let result: AcousticQueryResult | undefined, failures = 0;
    const cacheOnly = options.cacheOnly === true || counters.networkBatches >= maxNetwork;
    for (;;) {
      try {
        if (cacheOnly) {
          if (!client.lookup) throw new Error('Validated cache-only lookup is unavailable.');
          result = await client.lookup(batch.map(row => row.id));
        } else result = await client.query(batch.map(row => row.id));
        break;
      }
      catch (error) {
        if (cacheOnly && error instanceof AcousticBrainzCacheMiss) {
          if (options.cacheOnly) cacheMissBatches++; else budgetSkippedBatches++;
          break;
        }
        if (!(error instanceof AcousticBrainzError) || !error.retryAt) throw error;
        failures++; const delay = Math.max(0, Date.parse(error.retryAt) - clock());
        if (!Number.isFinite(delay) || failures >= maxFailures || delay > maxWait - waited) throw error;
        options.onProgress?.({ phase: 'cooldown', ...counters, reason: error.reason, ...(error.status === undefined ? {} : { status: error.status }), retryAfterMs: delay, failures });
        const began = clock(); let remaining = delay;
        while (remaining > 0) { await sleep(Math.min(remaining, 60_000)); remaining = Math.max(0, delay - (clock() - began)); }
        waited += Math.max(delay, clock() - began);
      }
    }
    if (!result) continue;
    queriedRecordings += batch.length;
    counters.batchesCompleted++; if (result.cached) counters.cachedBatches++; else counters.networkBatches++;
    const { high, cached: _cached, ...queryEvidence } = result; queries.push(queryEvidence);
    for (const feature of recordingFeatures(batch, {}, high)) {
      if (!feature.moods?.length) continue;
      const creditKey = songCreditKey(feature);
      credits.push({ creditKey, genres: [], styles: [], moods: feature.moods.map(mood => mood.label),
        metadataEvidence: { moods: { basis: 'model-estimate', source: 'acousticbrainz', ids: [feature.id] } } });
      evidence.push({ creditKey, mbid: feature.id, moods: feature.moods, querySha256: result.querySha256, observedAt: result.observedAt });
    }
    options.onProgress?.({ phase: 'batch', ...counters, classifiedCredits: credits.length });
  }
  const output: AcousticCatalogResult = { version: 1, source: 'acousticbrainz', decision: 'candidate', licence: 'CC0-1.0', licenceUrl: LICENCE_URL,
    catalogRevision: prepared.catalogRevision, catalogSourceDataSha256: prepared.sourceDataSha256,
    sourceMusicBrainz: { sha256: options.musicBrainzSha256, dataset: manifest.dataset, observedAt: manifest.observedAt }, credits, evidence, queries,
    providerCoverage: { mode: queriedRecordings === selected.records.length ? 'complete' : 'partial', selectedRecordings: selected.records.length,
      queriedRecordings, unobservedRecordings: selected.records.length - queriedRecordings, completedBatches: counters.batchesCompleted,
      cacheMissBatches, budgetSkippedBatches, cacheOnly: options.cacheOnly === true, maxNetworkBatches: maxNetwork },
    counts: { ...selected.counts, queriedRecordings, unobservedCredits: selected.records.length - queriedRecordings, classifiedCredits: credits.length,
      noPositiveMoodCredits: queriedRecordings - credits.length, cachedBatches: counters.cachedBatches, networkBatches: counters.networkBatches } };
  const bytes = Buffer.from(JSON.stringify(output) + '\n');
  if (bytes.length > 128 * 1024 * 1024) throw new Error('Public AcousticBrainz candidate output is oversized.');
  await writeFile(options.outputFile, bytes, { flag: 'wx', mode: 0o600 });
  options.onProgress?.({ phase: 'complete', ...counters, classifiedCredits: credits.length, queriedRecordings,
    unobservedRecordings: selected.records.length - queriedRecordings, providerCoverage: output.providerCoverage.mode }); return output;
}

async function main() {
  const data = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');
  const values = { inputFile: join(data, 'current-catalog.json'), musicBrainzFile: '', musicBrainzSha256: '',
    cacheDirectory: join(data, 'acousticbrainz-cache'), outputFile: join(data, 'acousticbrainz-mood-result.json') };
  const flags = { '--input': 'inputFile', '--musicbrainz': 'musicBrainzFile', '--musicbrainz-sha256': 'musicBrainzSha256',
    '--cache-directory': 'cacheDirectory', '--output': 'outputFile' } as const;
  const args = process.argv.slice(2);
  let cacheOnly = false, maxNetworkBatches = 60, maxBatches = 20_834;
  for (let at = 0; at < args.length; at++) {
    if (args[at] === '--cache-only') { cacheOnly = true; continue; }
    if (args[at] === '--max-network-batches' || args[at] === '--max-batches') {
      const key = args[at], value = args[++at];
      if (!value || !/^\d{1,5}$/.test(value)) throw new Error('Invalid public batch budget.');
      if (key === '--max-batches') maxBatches = Number(value); else maxNetworkBatches = Number(value);
      continue;
    }
    const arg = args[at] as keyof typeof flags, key = flags[arg];
    if (!key || !args[at + 1] || args[at + 1].startsWith('--')) throw new Error('Invalid public AcousticBrainz runner arguments.');
    const value = args[++at]; values[key] = key === 'musicBrainzSha256' ? value : resolve(value);
  }
  await runPublicAcousticBrainzCatalog({ ...values, cacheOnly, maxNetworkBatches, maxBatches, onProgress: value => console.error(JSON.stringify(value)) });
}
if (isOperatorEntrypoint(import.meta.url, 'acousticbrainz-catalog')) void main().catch(error => {
  console.error(JSON.stringify(error instanceof AcousticBrainzError ? { phase: 'failed', reason: error.reason,
    ...(error.detail === undefined ? {} : { detail: error.detail }), ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.retryAt ? { retryAfterMs: Math.max(0, Date.parse(error.retryAt) - Date.now()) } : {}) } :
    { phase: 'failed', code: 'ACOUSTICBRAINZ_PUBLIC_RUN_FAILED' })); process.exitCode = 1;
});
