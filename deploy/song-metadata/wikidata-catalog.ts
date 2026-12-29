/** Public CC0 Wikidata candidates only. Root reviews a digest-bound plan before promotion. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { songCreditKey } from './enrichment-model';
import type { ReviewedCreditClassification } from './discover-projection';

export const WIKIDATA_ENDPOINT = 'https://query.wikidata.org/sparql';
export const WIKIDATA_LICENCE = 'https://creativecommons.org/publicdomain/zero/1.0/';
/** Q7366's official English label was checked as "song" on 2026-12-29. */
export const WIKIDATA_SONG_CLASS = 'Q7366';
const UA = 'TheProperVolume-KaraBooth-Catalog/1.4.0 (+https://thepropervolume.com/)';
const QID = /^Q[1-9][0-9]{0,14}$/;
const MBID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const MAX_ROWS = 2_000;
const MAX_BYTES = 2 * 1024 * 1024;
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 500): value is string => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\ufffd]/u.test(value);
const unique = (values: readonly string[]) => [...new Set(values)].sort(compare);
export const wikidataArtistKey = (artist: string): string => JSON.parse(songCreditKey({ title: '', artist }))[1];
const literal = (value: string) => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const iso = (value: number) => new Date(value).toISOString();
const validTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value;
const missing = (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';

export type WikidataTerm = { type: 'uri' | 'literal' | 'typed-literal'; value: string; 'xml:lang'?: string; datatype?: string };
export type WikidataBinding = Record<string, WikidataTerm>;
export type WikidataResponse = { head: { vars: string[] }; results: { bindings: WikidataBinding[] } };
export type WikidataQueryEvidence = { querySha256: string; observedAt: string; licence: 'CC0-1.0'; licenceUrl: string; endpoint: string };
export type WikidataQueryResult = WikidataQueryEvidence & { response: WikidataResponse; cached: boolean };
export type WikidataArtistObservation = WikidataQueryEvidence & { artist: string; artistKey: string; rows: WikidataBinding[]; requestedArtists?: string[] };
export type WikidataQueryClient = { query(query: string): Promise<WikidataQueryResult>;
  /** Fresh validated cache only; never falls back to HTTP or changes a cooldown. */
  lookup?(query: string): Promise<WikidataQueryResult>;
  artistObservations?(artists: readonly string[]): Promise<WikidataArtistObservation[]>;
  rememberArtists?(artists: readonly string[], result: WikidataQueryResult): Promise<WikidataArtistObservation[]> };
export class WikidataCacheMiss extends Error {
  constructor() { super('No fresh validated Wikidata query cache is available.'); this.name = 'WikidataCacheMiss'; }
}
export type WikidataQueryOptions = {
  cacheDirectory: string; userAgent?: string; fetch?: typeof globalThis.fetch;
  now?: () => number; sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number; intervalMs?: number; failureCooldownMs?: number; cacheTtlMs?: number;
};
export class WikidataCooldownError extends Error {
  constructor(readonly retryAt: string, readonly reason: 'cooldown' | 'http' | 'network' | 'timeout' = 'cooldown', readonly status?: number) {
    super('Wikidata query cooldown is active.'); this.name = 'WikidataCooldownError';
  }
}
/** Safe categories only: provider content, query text and raw error messages are not exposed. */
export class WikidataQueryError extends Error {
  constructor(readonly reason: 'schema' | 'http' | 'storage', readonly status?: number) {
    super('Wikidata query failed closed.'); this.name = 'WikidataQueryError';
  }
}
// The production fetch function shares one lane across clients/cache directories
// in this process. Operators still run one enrichment process, not parallel jobs.
const requestLanes = new WeakMap<typeof globalThis.fetch, { tail: Promise<unknown>; nextRequest: number; blockedUntil: number }>();

function response(value: unknown): WikidataResponse {
  if (!object(value) || !object(value.head) || !Array.isArray(value.head.vars) || value.head.vars.length > 16 ||
      value.head.vars.some(v => typeof v !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(v)) ||
      !object(value.results) || !Array.isArray(value.results.bindings) || value.results.bindings.length > MAX_ROWS)
    throw new Error('Invalid or truncated Wikidata response.');
  const vars = new Set(value.head.vars as string[]);
  for (const row of value.results.bindings) {
    if (!object(row) || Object.keys(row).some(key => !vars.has(key))) throw new Error('Invalid Wikidata binding.');
    for (const cell of Object.values(row)) {
      if (!object(cell) || Object.keys(cell).some(key => !['type', 'value', 'xml:lang', 'datatype'].includes(key)) ||
          !['uri', 'literal', 'typed-literal'].includes(String(cell.type)) || !text(cell.value, 1_000) ||
          cell.type === 'uri' && !/^https?:\/\/www\.wikidata\.org\/entity\/Q[1-9][0-9]{0,14}$/.test(cell.value) ||
          cell['xml:lang'] !== undefined && !/^[A-Za-z-]{1,32}$/.test(String(cell['xml:lang'])) ||
          cell.datatype !== undefined && (typeof cell.datatype !== 'string' || !/^http:\/\/www\.w3\.org\/2001\/XMLSchema#[a-zA-Z]+$/.test(cell.datatype)))
        throw new Error('Invalid Wikidata term.');
    }
  }
  return value as unknown as WikidataResponse;
}

async function privateJSON(file: string, maximum: number): Promise<unknown | undefined> {
  let handle;
  try {
    const pathInfo = await lstat(file);
    if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) throw new Error('Invalid Wikidata cache file.');
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximum || info.dev !== pathInfo.dev || info.ino !== pathInfo.ino ||
        process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('Invalid Wikidata cache file.');
    const bytes = await handle.readFile();
    if (bytes.length > maximum) throw new Error('Oversized Wikidata cache file.');
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) { if (missing(error)) return undefined; throw error; }
  finally { await handle?.close(); }
}

async function atomicJSON(directory: string, name: string, value: unknown) {
  const pending = join(directory, '.' + name + '.' + randomUUID() + '.tmp');
  const handle = await open(pending, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try { await rename(pending, join(directory, name)); }
  catch (error) { await unlink(pending).catch(() => {}); throw error; }
}

export function createWikidataQueryClient(options: WikidataQueryOptions): WikidataQueryClient {
  if (!isAbsolute(options.cacheDirectory) || /[\p{Cc}\p{Cs}]/u.test(options.cacheDirectory)) throw new Error('Use an absolute Wikidata cache directory.');
  const directory = resolve(options.cacheDirectory), userAgent = options.userAgent ?? UA;
  if (!text(userAgent, 240) || userAgent.length < 30 || !/https:\/\//.test(userAgent)) throw new Error('Provide a meaningful Wikidata User-Agent with a contact URL.');
  const clock = options.now ?? Date.now, sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const pace = options.now ?? (() => performance.now());
  const interval = options.intervalMs ?? 1_100, timeout = options.timeoutMs ?? 20_000, failureCooldown = options.failureCooldownMs ?? 60_000;
  const cacheTtl = options.cacheTtlMs ?? 30 * DAY;
  if (!Number.isSafeInteger(interval) || interval < 1_000 || interval > 60_000 || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000 ||
      !Number.isSafeInteger(failureCooldown) || failureCooldown < 1_000 || failureCooldown > DAY ||
      !Number.isSafeInteger(cacheTtl) || cacheTtl < HOUR || cacheTtl > 90 * DAY) throw new Error('Invalid Wikidata request limits.');
  const fetcher = options.fetch ?? globalThis.fetch;
  const lane = requestLanes.get(fetcher) ?? { tail: Promise.resolve(), nextRequest: 0, blockedUntil: 0 }; requestLanes.set(fetcher, lane);
  const ready = (async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.mode & 0o077) !== 0 ||
        process.getuid && info.uid !== process.getuid())
      throw new Error('Wikidata cache must be an owned private directory.');
  })();
  const artistDirectory = join(directory, 'artists-v1');
  let artistReady: Promise<void> | undefined;
  const prepareArtists = () => artistReady ??= (async () => {
    await ready; await mkdir(artistDirectory, { recursive: true, mode: 0o700 }); const info = await lstat(artistDirectory);
    if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.mode & 0o077) !== 0 || process.getuid && info.uid !== process.getuid())
      throw new Error('Wikidata artist observations require private custody.');
  })();
  const canonicalRows = (rows: WikidataBinding[]) => [...new Map(rows.map(row => {
    if (Object.keys(row).some(key => !['requested', 'artist', 'artistLabel', 'mbid', 'genre', 'genreLabel'].includes(key))) throw new Error('Invalid artist observation fields.');
    const entries = Object.entries(row).sort(([a], [b]) => compare(a, b)).map(([key, cell]) => {
      return [key, Object.fromEntries(Object.entries(cell).sort(([a], [b]) => compare(a, b)))] as const;
    });
    const canonical = Object.fromEntries(entries) as WikidataBinding;
    return [JSON.stringify(canonical), canonical] as const;
  })).entries()].sort(([a], [b]) => compare(a, b)).map(([, row]) => row);
  const evidence = (value: unknown): WikidataQueryEvidence => {
    if (!object(value) || !SHA.test(String(value.querySha256)) || !validTime(value.observedAt) || value.endpoint !== WIKIDATA_ENDPOINT ||
        value.licence !== 'CC0-1.0' || value.licenceUrl !== WIKIDATA_LICENCE) throw new Error('Invalid artist observation provenance.');
    return { querySha256: String(value.querySha256), observedAt: value.observedAt, endpoint: WIKIDATA_ENDPOINT, licence: 'CC0-1.0', licenceUrl: WIKIDATA_LICENCE };
  };
  const fresh = (observedAt: string) => { const age = clock() - Date.parse(observedAt); return age >= 0 && age < cacheTtl; };
  const parseObservation = (value: unknown, expectedKey: string): WikidataArtistObservation => {
    if (!object(value) || Object.keys(value).filter(key => key !== 'requestedArtists').sort().join(',') !== 'artist,artistKey,endpoint,licence,licenceUrl,observedAt,querySha256,rows,rowsSha256,version' ||
        value.version !== 1 || !text(value.artist) || value.artistKey !== expectedKey || wikidataArtistKey(value.artist) !== expectedKey || !Array.isArray(value.rows) ||
        value.rowsSha256 !== digest(JSON.stringify(value.rows))) throw new Error('Invalid stable Wikidata artist observation.');
    const rows = response({ head: { vars: ['requested', 'artist', 'artistLabel', 'mbid', 'genre', 'genreLabel'] }, results: { bindings: value.rows } }).results.bindings;
    if (JSON.stringify(canonicalRows(rows)) !== JSON.stringify(rows) || rows.some(row => !label(row.requested, 500) ||
        wikidataArtistKey(label(row.requested, 500)!) !== expectedKey || !entity(row.artist))) throw new Error('Invalid stable artist identity.');
    const membership = value.requestedArtists;
    if (membership !== undefined && (!Array.isArray(membership) || !membership.length || membership.length > 25 || membership.some(name => !text(name)) ||
        !membership.some(name => wikidataArtistKey(name as string) === expectedKey) || digest(wikidataArtistQuery(membership as string[])) !== value.querySha256))
      throw new Error('Stable artist observation query membership does not match.');
    return { ...evidence(value), artist: value.artist, artistKey: expectedKey, rows, ...(membership === undefined ? {} : { requestedArtists: membership as string[] }) };
  };
  const readObservation = async (key: string) => {
    const value = await privateJSON(join(artistDirectory, digest(key) + '.json'), MAX_BYTES + 32_768);
    if (value === undefined) return undefined;
    const observation = parseObservation(value, key);
    // A legacy empty response cannot prove that an absent name was requested.
    // Recover it from an exact batch SHA during bootstrap, or leave it unobserved.
    if (!observation.rows.length && !observation.requestedArtists) return undefined;
    if (fresh(observation.observedAt)) {
      const source = parseQueryCache(await privateJSON(join(directory, observation.querySha256 + '.json'), MAX_BYTES + 32_768), observation.querySha256);
      if (!source || source.observedAt !== observation.observedAt || JSON.stringify(canonicalRows(source.response.results.bindings.filter(row =>
          label(row.requested, 500) && wikidataArtistKey(label(row.requested, 500)!) === key))) !== JSON.stringify(observation.rows))
        throw new Error('Stable artist observation does not match its original query evidence.');
    }
    return observation;
  };
  const saveObservation = async (value: WikidataArtistObservation) => {
    const prior = await readObservation(value.artistKey);
    if (prior && fresh(prior.observedAt)) {
      if (prior.observedAt === value.observedAt && JSON.stringify(prior.rows) !== JSON.stringify(value.rows)) throw new Error('Conflicting stable Wikidata artist observations.');
      if (Date.parse(prior.observedAt) >= Date.parse(value.observedAt)) return prior;
    }
    await atomicJSON(artistDirectory, digest(value.artistKey) + '.json', { version: 1, ...value, rowsSha256: digest(JSON.stringify(value.rows)) });
    return value;
  };
  const parseQueryCache = (value: unknown, querySha256: string): WikidataQueryResult | undefined => {
    if (!object(value) || Object.keys(value).sort().join(',') !== 'endpoint,licence,licenceUrl,observedAt,querySha256,response,responseSha256,version' ||
        value.version !== 1 || value.querySha256 !== querySha256 || value.responseSha256 !== digest(JSON.stringify(value.response))) throw new Error('Invalid bootstrap Wikidata query cache.');
    const ev = evidence(value), parsed = response(value.response);
    return fresh(ev.observedAt) ? { ...ev, response: parsed, cached: true } : undefined;
  };
  const groupObservations = (names: readonly string[] | undefined, result: WikidataQueryResult): WikidataArtistObservation[] => {
    const ev = evidence(result), requested = names && new Map(names.map(name => [wikidataArtistKey(name), name]));
    const groups = new Map<string, { artist: string; rows: WikidataBinding[] }>();
    for (const name of names ?? []) groups.set(wikidataArtistKey(name), { artist: name, rows: [] });
    for (const row of result.response.results.bindings) {
      const name = label(row.requested, 500);
      if (!name || !entity(row.artist) || requested && !requested.has(wikidataArtistKey(name))) throw new Error('Unexpected bootstrap artist identity.');
      const key = wikidataArtistKey(name), group = groups.get(key) ?? { artist: name, rows: [] }; group.rows.push(row); groups.set(key, group);
    }
    return [...groups].map(([artistKey, group]) => ({ ...ev, artist: group.artist, artistKey, rows: canonicalRows(group.rows),
      ...(names === undefined ? {} : { requestedArtists: [...names] }) }));
  };
  const rememberArtists = async (names: readonly string[], result: WikidataQueryResult) => {
    if (!names.length || names.length > 25 || names.some(name => !text(name)) || result.querySha256 !== digest(wikidataArtistQuery(names))) throw new Error('Artist observation query pin does not match requested names.');
    await prepareArtists(); response(result.response);
    const values = groupObservations(names, result), output: WikidataArtistObservation[] = [];
    for (const value of values) output.push(await saveObservation(value));
    return output;
  };
  const artistObservations = async (names: readonly string[]) => {
    if (names.length > 40_000 || names.some(name => !text(name))) throw new Error('Invalid bounded artist observation request.');
    await prepareArtists();
    const wanted = new Map(names.map(name => [wikidataArtistKey(name), name])), selected = new Map<string, WikidataArtistObservation>();
    for (const key of wanted.keys()) { const prior = await readObservation(key); if (prior && fresh(prior.observedAt)) selected.set(key, prior); }
    // Recover legacy positive groups from their original validated responses.
    // Empty groups are recovered only when the exact original query SHA matches
    // a known requested-name batch; no absent names are inferred from rows.
    const files = (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    if (files.length > 100_000) throw new Error('Wikidata query cache index exceeds its bound.');
    const memberships = new Map(chunks([...wanted.values()].sort(compare)).map(batch => [digest(wikidataArtistQuery(batch)), batch]));
    const bootstrapped = new Map<string, WikidataArtistObservation>();
    for (const file of files.sort(compare)) {
      const querySha = file.slice(0, -5), result = parseQueryCache(await privateJSON(join(directory, file), MAX_BYTES + 32_768), querySha);
      if (!result || !result.response.head.vars.includes('mbid') || !result.response.head.vars.includes('requested') || result.response.head.vars.includes('work')) continue;
      for (const value of groupObservations(memberships.get(querySha), result)) {
        if (!wanted.has(value.artistKey)) continue;
        const prior = bootstrapped.get(value.artistKey) ?? selected.get(value.artistKey);
        if (prior && prior.observedAt === value.observedAt && JSON.stringify(prior.rows) !== JSON.stringify(value.rows)) throw new Error('Conflicting legacy Wikidata artist observations.');
        if (!prior || Date.parse(value.observedAt) > Date.parse(prior.observedAt)) bootstrapped.set(value.artistKey, value);
      }
    }
    for (const value of bootstrapped.values()) selected.set(value.artistKey, await saveObservation(value));
    return [...selected.values()].sort((a, b) => compare(a.artistKey, b.artistKey));
  };
  async function execute(query: string, cacheOnly = false): Promise<WikidataQueryResult> {
    if (!text(query, 80_000)) throw new Error('Invalid bounded Wikidata query.');
    await ready;
    const querySha256 = digest(query), file = join(directory, querySha256 + '.json');
    const prior = await privateJSON(file, MAX_BYTES + 32_768);
    if (prior !== undefined) {
      if (!object(prior) || Object.keys(prior).sort().join(',') !== 'endpoint,licence,licenceUrl,observedAt,querySha256,response,responseSha256,version' ||
          prior.version !== 1 || prior.endpoint !== WIKIDATA_ENDPOINT || prior.querySha256 !== querySha256 || !validTime(prior.observedAt) ||
          prior.licence !== 'CC0-1.0' || prior.licenceUrl !== WIKIDATA_LICENCE || prior.responseSha256 !== digest(JSON.stringify(prior.response)))
        throw new Error('Wikidata query cache failed validation.');
      // Forward-dated caches cannot defer refresh indefinitely after a clock
      // correction. Keep stale bytes until a fresh, validated query replaces them.
      const age = clock() - Date.parse(prior.observedAt);
      if (age >= 0 && age < cacheTtl) return { querySha256, observedAt: prior.observedAt, endpoint: WIKIDATA_ENDPOINT,
        licence: 'CC0-1.0', licenceUrl: WIKIDATA_LICENCE, response: response(prior.response), cached: true };
    }
    if (cacheOnly) throw new WikidataCacheMiss();
    const cooldown = await privateJSON(join(directory, 'cooldown-v1.json'), 4_096);
    if (cooldown !== undefined) {
      if (!object(cooldown) || cooldown.version !== 1 || typeof cooldown.until !== 'number' || !Number.isSafeInteger(cooldown.until) || cooldown.until < 0 ||
          cooldown.reason !== undefined && !['http', 'network', 'timeout'].includes(String(cooldown.reason)) ||
          cooldown.status !== undefined && (!Number.isInteger(cooldown.status) || Number(cooldown.status) < 100 || Number(cooldown.status) > 599))
        throw new Error('Invalid Wikidata cooldown record.');
      lane.blockedUntil = Math.max(lane.blockedUntil, cooldown.until);
    }
    if (lane.blockedUntil > clock()) throw new WikidataCooldownError(iso(lane.blockedUntil));
    const wait = lane.nextRequest - pace();
    if (wait > 0) await sleep(wait);
    const started = clock(); lane.nextRequest = pace() + interval;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeout);
    let until = started + failureCooldown;
    let stage: 'network' | 'schema' | 'storage' = 'network';
    try {
      const url = new URL(WIKIDATA_ENDPOINT); url.searchParams.set('query', query); url.searchParams.set('format', 'json');
      const result = await fetcher(url, { method: 'GET', headers: { Accept: 'application/sparql-results+json', 'User-Agent': userAgent },
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: abort.signal });
      if (result.status !== 200) {
        const retry = result.headers.get('retry-after');
        const retryAt = retry && /^\d{1,12}$/.test(retry) ? clock() + Number(retry) * 1_000 : retry ? Date.parse(retry) : NaN;
        if (Number.isFinite(retryAt)) until = Math.max(until, Math.min(8_640_000_000_000_000, retryAt));
        await result.body?.cancel();
        if (result.status === 429 || result.status >= 500) throw new WikidataCooldownError(iso(Math.ceil(until)), 'http', result.status);
        throw new WikidataQueryError('http', result.status);
      }
      stage = 'schema';
      if (!/^(?:application\/sparql-results\+json|application\/json)(?:;|$)/i.test(result.headers.get('content-type') ?? '') ||
          Number(result.headers.get('content-length') ?? 0) > MAX_BYTES || !result.body) throw new Error('Invalid Wikidata response type or size.');
      const reader = result.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          bytes += part.value.length;
          if (bytes > MAX_BYTES) throw new Error('Oversized Wikidata response.');
          chunks.push(part.value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      const parsed = response(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))), observedAt = iso(clock());
      const evidence = { querySha256, observedAt, endpoint: WIKIDATA_ENDPOINT, licence: 'CC0-1.0' as const, licenceUrl: WIKIDATA_LICENCE };
      stage = 'storage';
      await atomicJSON(directory, querySha256 + '.json', { version: 1, ...evidence, responseSha256: digest(JSON.stringify(parsed)), response: parsed });
      return { ...evidence, response: parsed, cached: false };
    } catch (error) {
      const timedOut = abort.signal.aborted;
      abort.abort();
      if (error instanceof WikidataQueryError) throw error;
      if (!(error instanceof WikidataCooldownError) && !timedOut && stage !== 'network') throw new WikidataQueryError(stage);
      const reason = error instanceof WikidataCooldownError ? error.reason : timedOut ? 'timeout' : 'network';
      const status = error instanceof WikidataCooldownError ? error.status : undefined;
      lane.blockedUntil = Math.max(lane.blockedUntil, Math.ceil(until));
      await atomicJSON(directory, 'cooldown-v1.json', { version: 1, until: Math.ceil(until), reason, ...(status === undefined ? {} : { status }) });
      throw new WikidataCooldownError(iso(Math.ceil(until)), reason, status);
    } finally { clearTimeout(timer); }
  }
  const enqueue = (query: string, cacheOnly = false) => {
    const task = lane.tail.then(() => execute(query, cacheOnly)); lane.tail = task.catch(() => {}); return task;
  };
  return { query: query => enqueue(query), lookup: query => enqueue(query, true), artistObservations, rememberArtists };
}

const PREFIX = 'PREFIX wd: <http://www.wikidata.org/entity/> PREFIX wdt: <http://www.wikidata.org/prop/direct/> ' +
  'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX skos: <http://www.w3.org/2004/02/skos/core#> ';
function batch(values: readonly string[]) {
  if (!values.length || values.length > 25 || values.some(v => !text(v))) throw new Error('Wikidata batches require 1–25 bounded public names.');
  return unique(values);
}
export function wikidataArtistQuery(names: readonly string[]) {
  return PREFIX + 'SELECT DISTINCT ?requested ?artist ?artistLabel ?mbid ?genre ?genreLabel WHERE { VALUES ?requested { ' +
    batch(names).map(v => literal(v) + '@en').join(' ') + ' } { ?artist rdfs:label ?requested } UNION { ?artist skos:altLabel ?requested } ' +
    '?artist wdt:P434 ?mbid . OPTIONAL { ?artist rdfs:label ?artistLabel FILTER(LANG(?artistLabel)="en") } ' +
    'OPTIONAL { ?artist wdt:P136 ?genre . OPTIONAL { ?genre rdfs:label ?genreLabel FILTER(LANG(?genreLabel)="en") } } } LIMIT ' + (MAX_ROWS + 1);
}
export function wikidataGenreQuery(ids: readonly string[]) {
  if (!ids.length || ids.length > 25 || ids.some(v => !QID.test(v))) throw new Error('Invalid genre entity batch.');
  return PREFIX + 'SELECT DISTINCT ?genre ?node ?nodeLabel ?parent ?parentLabel WHERE { VALUES ?genre { ' + unique(ids).map(v => 'wd:' + v).join(' ') + ' } ' +
    'BIND(?genre AS ?node) ' +
    'OPTIONAL { ?node rdfs:label ?nodeLabel FILTER(LANG(?nodeLabel)="en") } OPTIONAL { ?node wdt:P279 ?parent . ' +
    'OPTIONAL { ?parent rdfs:label ?parentLabel FILTER(LANG(?parentLabel)="en") } } } LIMIT ' + (MAX_ROWS + 1);
}
export function wikidataSongQuery(credits: readonly { title: string; artistQid: string }[]) {
  if (!credits.length || credits.length > 25 || credits.some(v => !text(v.title) || !QID.test(v.artistQid))) throw new Error('Invalid exact song batch.');
  return PREFIX + 'SELECT DISTINCT ?requested ?artist ?work ?genre ?genreLabel WHERE { VALUES (?requested ?artist) { ' +
    credits.map(v => '(' + literal(v.title) + '@en wd:' + v.artistQid + ')').join(' ') + ' } ' +
    '{ ?work rdfs:label ?requested } UNION { ?work skos:altLabel ?requested } ?work wdt:P175 ?artist ; wdt:P31/wdt:P279* wd:' + WIKIDATA_SONG_CLASS + ' . ' +
    'OPTIONAL { ?work wdt:P136 ?genre . OPTIONAL { ?genre rdfs:label ?genreLabel FILTER(LANG(?genreLabel)="en") } } } LIMIT ' + (MAX_ROWS + 1);
}

function entity(term: WikidataTerm | undefined) {
  const match = term?.type === 'uri' && term.value.match(/^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]{0,14})$/);
  return match ? match[1] : undefined;
}
function label(term: WikidataTerm | undefined, maximum = 160) {
  return term && term.type !== 'uri' && (term['xml:lang'] === undefined || term['xml:lang'] === 'en') && text(term.value, maximum) ? term.value : undefined;
}
export type WikidataGenre = { qid: string; label: string };
export type WikidataGenreGraph = { labels: Record<string, string>; edges: { child: string; parent: string }[] };
/** Exact English Wikidata genre labels, not substring/artist-name heuristics.
 * A broad genre requires this label on the observed P136 item or a node reached
 * along the observed P279 graph. Unmapped nodes remain unknown; no mood is derived.
 */
export const WIKIDATA_BROAD_GENRE_ROOT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'rock music': 'Rock', 'pop music': 'Pop', 'hip hop music': 'Hip Hop', 'electronic music': 'Electronic',
  'country music': 'Country', jazz: 'Jazz', blues: 'Blues', 'classical music': 'Classical',
  'folk music': 'Folk', reggae: 'Reggae', 'soul music': 'Soul', 'rhythm and blues': 'R&B',
  'heavy metal': 'Metal', 'punk rock': 'Punk', 'gospel music': 'Gospel', disco: 'Disco',
  'Latin music': 'Latin', 'dance music': 'Dance',
});
export function classifyWikidataGenres(genres: readonly WikidataGenre[], graph: WikidataGenreGraph) {
  if (genres.length > 40) throw new Error('Too many Wikidata genre labels.');
  const broad = new Set<string>(), styles = new Set<string>(), unknown: WikidataGenre[] = [];
  const parents = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!QID.test(edge.child) || !QID.test(edge.parent)) throw new Error('Invalid Wikidata genre graph.');
    const list = parents.get(edge.child) ?? []; list.push(edge.parent); parents.set(edge.child, list);
  }
  for (const genre of genres) {
    if (!QID.test(genre.qid) || !text(genre.label, 160)) throw new Error('Invalid Wikidata genre.');
    const found = new Set<string>(), visited = new Set<string>(), pending = [genre.qid];
    while (pending.length) {
      const id = pending.pop()!; if (visited.has(id)) continue; visited.add(id);
      if (visited.size > 4_000) throw new Error('Oversized Wikidata ancestor graph.');
      const observed = id === genre.qid ? genre.label : graph.labels[id];
      const root = observed && WIKIDATA_BROAD_GENRE_ROOT_LABELS[observed];
      if (root) found.add(root);
      pending.push(...parents.get(id) ?? []);
    }
    if (!found.size) { unknown.push(genre); continue; }
    for (const root of found) broad.add(root);
    if (!WIKIDATA_BROAD_GENRE_ROOT_LABELS[genre.label]) styles.add(genre.label);
  }
  if (broad.size > 40 || styles.size > 40) throw new Error('Too many mapped Wikidata labels.');
  return { genres: [...broad].sort(compare), styles: [...styles].sort(compare), moods: [] as string[], unknown };
}

export type PublicWikidataArtistReference = { artist: string; artistKey: string; qid: string; musicBrainzArtistId: string; label: string;
  genres: WikidataGenre[]; querySha256: string; observedAt: string };
export type WikidataCreditEvidence = { creditKey: string; basis: 'artist-fallback' | 'direct-song'; artistQid: string; workQid?: string;
  genres: WikidataGenre[]; queryEvidence: WikidataQueryEvidence[] };
export type WikidataCatalogResult = { version: 1; source: 'wikidata'; decision: 'candidate'; licence: 'CC0-1.0'; licenceUrl: string;
  artistReferences: PublicWikidataArtistReference[]; credits: ReviewedCreditClassification[]; evidence: WikidataCreditEvidence[];
  unobservedArtistKeys: string[]; unobservedCreditKeys: string[];
  genreGraph: WikidataGenreGraph; queries: WikidataQueryEvidence[];
  providerCoverage: { mode: 'complete' | 'partial'; selectedArtists: number; observedArtists: number; unobservedArtists: number;
    totalArtistBatches: number; observedArtistBatches: number; cachedArtistBatches: number; networkArtistBatches: number;
    maxArtistBatches: number; maxNetworkArtistBatches: number; genreGraphComplete: true; genreEntitiesQueried: number; genreBatchesQueried: number };
  counts: { inputCredits: number; uniqueCredits: number; uniqueArtists: number; matchedArtists: number; ambiguousArtists: number;
    observedArtists: number; unobservedArtists: number; observedUnknownArtists: number;
    quarantinedArtists: number; quarantinedArtistRows: number; unknownArtists: number; ambiguousCredits: number; classifiedCredits: number; unknownCredits: number } };
type ArtistGroup = { qids: Set<string>; mbids: Set<string>; label?: string; genres: Map<string, string>; evidence: WikidataQueryEvidence[] };
type SongGroup = { works: Set<string>; genres: Map<string, string>; evidence: WikidataQueryEvidence[] };
const provenance = ({ querySha256, observedAt, endpoint, licence, licenceUrl }: WikidataQueryEvidence): WikidataQueryEvidence => ({ querySha256, observedAt, endpoint, licence, licenceUrl });
function chunks<T>(values: readonly T[], size = 25): T[][] { const result: T[][] = []; for (let at = 0; at < values.length; at += size) result.push(values.slice(at, at + size)); return result; }

/** Four directly queried P279 layers replace endpoint-wide UNION/property-path scans.
 * Each edge and label is a real observation; cycles never cause repeat requests.
 * The final layer may observe a parent's label without querying that parent's parents.
 */
export async function resolveWikidataGenreGraph(roots: readonly string[], client: WikidataQueryClient,
  limits: { maxNodes?: number; maxEdges?: number } = {}) {
  const maxNodes = limits.maxNodes ?? 20_000, maxEdges = limits.maxEdges ?? 80_000;
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 40_000 || !Number.isSafeInteger(maxEdges) || maxEdges < 1 || maxEdges > 160_000 ||
      roots.length > 20_000 || roots.some(id => !QID.test(id))) throw new Error('Invalid bounded Wikidata graph plan.');
  const graph: WikidataGenreGraph = { labels: {}, edges: [] }, queries: WikidataQueryEvidence[] = [];
  const evidenceByNode = new Map<string, WikidataQueryEvidence>(), visited = new Set<string>(), discovered = new Set(roots), edgeKeys = new Set<string>();
  if (discovered.size > maxNodes) throw new Error('Oversized Wikidata genre graph.');
  let frontier = unique(roots);
  for (let layer = 0; layer < 4 && frontier.length; layer++) {
    const current = frontier.filter(id => !visited.has(id)), next = new Set<string>();
    for (const ids of chunks(current)) {
      const result = await client.query(wikidataGenreQuery(ids)), ev = provenance(result); queries.push(ev);
      for (const id of ids) { visited.add(id); evidenceByNode.set(id, ev); }
      for (const row of result.response.results.bindings) {
        const genre = entity(row.genre), node = entity(row.node), parent = entity(row.parent);
        if (!genre || !ids.includes(genre) || node !== genre || row.parent !== undefined && !parent) throw new Error('Unexpected direct Wikidata ancestor graph.');
        const nodeLabel = label(row.nodeLabel), parentLabel = label(row.parentLabel);
        if (nodeLabel) graph.labels[node] = nodeLabel;
        if (parent && parentLabel) graph.labels[parent] = parentLabel;
        if (!parent) continue;
        discovered.add(parent);
        if (discovered.size > maxNodes) throw new Error('Oversized Wikidata genre graph.');
        const edge = node + ':' + parent;
        if (!edgeKeys.has(edge)) {
          if (edgeKeys.size >= maxEdges) throw new Error('Oversized Wikidata genre graph edges.');
          edgeKeys.add(edge); graph.edges.push({ child: node, parent });
        }
        if (!visited.has(parent)) next.add(parent);
      }
    }
    frontier = [...next].sort(compare);
  }
  graph.labels = Object.fromEntries(Object.entries(graph.labels).sort(([a], [b]) => compare(a, b)));
  graph.edges.sort((a, b) => compare(a.child, b.child) || compare(a.parent, b.parent));
  return { graph, queries, evidenceByNode, queriedNodes: visited.size, observedNodes: discovered.size };
}

export async function enrichWikidataCatalog(catalog: readonly { artist: string; title: string }[], options: {
  client: WikidataQueryClient; directSongs?: boolean; maxArtists?: number; maxCredits?: number;
  maxArtistBatches?: number; maxNetworkArtistBatches?: number;
}): Promise<WikidataCatalogResult> {
  const maxArtistBatches = options.maxArtistBatches ?? 1600, maxNetworkArtistBatches = options.maxNetworkArtistBatches ?? 60;
  if (!Number.isSafeInteger(maxArtistBatches) || maxArtistBatches < 1 || maxArtistBatches > 1600 ||
      !Number.isSafeInteger(maxNetworkArtistBatches) || maxNetworkArtistBatches < 0 || maxNetworkArtistBatches > 1600)
    throw new Error('Invalid bounded Wikidata artist batch budget.');
  if (catalog.length > (options.maxCredits ?? 250_000) || catalog.some(v => !text(v.artist) || !text(v.title))) throw new Error('Invalid bounded public catalog credits.');
  const credits = new Map(catalog.map(v => [songCreditKey(v), { artist: v.artist, title: v.title }]));
  const artists = new Map<string, string>(); for (const row of credits.values()) artists.set(wikidataArtistKey(row.artist), row.artist);
  if (artists.size > (options.maxArtists ?? 40_000)) throw new Error('Too many public artist names.');
  const groups = new Map<string, ArtistGroup>(), queries: WikidataQueryEvidence[] = [], quarantined = new Set<string>();
  let quarantinedArtistRows = 0, networkArtistBatches = 0;
  const cachedArtistQueries = new Set<string>(), seenQueries = new Set<string>();
  const addQuery = (ev: WikidataQueryEvidence) => { if (!seenQueries.has(ev.querySha256)) {
    seenQueries.add(ev.querySha256); queries.push({ querySha256: ev.querySha256, observedAt: ev.observedAt, endpoint: ev.endpoint, licence: ev.licence, licenceUrl: ev.licenceUrl });
  } };
  const observedArtists = new Set<string>(), artistBatches = chunks([...artists.values()].sort(compare));
  const applyRows = (rows: readonly WikidataBinding[], ev: WikidataQueryEvidence, requested: Set<string>) => {
    ev = provenance(ev);
    for (const row of rows) {
      const name = label(row.requested, 500), qid = entity(row.artist), mbid = row.mbid?.value;
      if (!name || !requested.has(wikidataArtistKey(name)) || !qid) throw new Error('Unexpected Wikidata artist identity.');
      const key = wikidataArtistKey(name);
      // A malformed P434 belongs to this exact requested credit. Suppress the
      // entire artist, including otherwise-valid sibling rows, rather than
      // choosing an identity or blocking unrelated artists in this catalog.
      if (row.mbid?.type === 'uri' || !mbid || !MBID.test(mbid)) { quarantined.add(key); quarantinedArtistRows++; continue; }
      const group: ArtistGroup = groups.get(key) ?? { qids: new Set(), mbids: new Set(), genres: new Map(), evidence: [] };
      group.qids.add(qid); group.mbids.add(mbid); group.label = label(row.artistLabel) ?? name;
      const genre = entity(row.genre), genreLabel = label(row.genreLabel); if (genre && genreLabel) group.genres.set(genre, genreLabel);
      if (!group.evidence.some(e => e.querySha256 === ev.querySha256)) group.evidence.push(ev); groups.set(key, group);
    }
  };
  for (const observation of await options.client.artistObservations?.([...artists.values()]) ?? []) {
    if (!artists.has(observation.artistKey) || wikidataArtistKey(observation.artist) !== observation.artistKey || observedArtists.has(observation.artistKey))
      throw new Error('Unexpected stable public artist observation.');
    observedArtists.add(observation.artistKey); cachedArtistQueries.add(observation.querySha256); addQuery(observation);
    applyRows(observation.rows, observation, new Set([observation.artistKey]));
  }
  // Batch only identities without a fresh observation. Adding or reordering a
  // public artist cannot change the membership of observations already proved.
  const missingNames = [...artists.values()].filter(name => !observedArtists.has(wikidataArtistKey(name))).sort(compare);
  for (const names of chunks(missingNames).slice(0, maxArtistBatches)) {
    const query = wikidataArtistQuery(names); let result: WikidataQueryResult;
    if (networkArtistBatches >= maxNetworkArtistBatches) {
      if (!options.client.lookup) throw new Error('Validated Wikidata cache lookup is unavailable.');
      try { result = await options.client.lookup(query); }
      catch (error) { if (error instanceof WikidataCacheMiss) continue; throw error; }
      if (!result.cached) throw new Error('Wikidata cache lookup returned an unverified network result.');
    } else result = await options.client.query(query);
    if (result.cached) cachedArtistQueries.add(result.querySha256); else networkArtistBatches++;
    const remembered = await options.client.rememberArtists?.(names, result);
    if (remembered && (remembered.length !== names.length || new Set(remembered.map(value => value.artistKey)).size !== names.length ||
        remembered.some(value => !names.some(name => wikidataArtistKey(name) === value.artistKey)))) throw new Error('Unexpected remembered artist observations.');
    if (remembered) for (const observation of remembered) {
      observedArtists.add(observation.artistKey); addQuery(observation); applyRows(observation.rows, observation, new Set([observation.artistKey]));
    } else {
      for (const name of names) observedArtists.add(wikidataArtistKey(name));
      const ev = provenance(result); addQuery(ev); applyRows(result.response.results.bindings, ev, new Set(names.map(wikidataArtistKey)));
    }
  }
  const references: PublicWikidataArtistReference[] = [], referenceMap = new Map<string, PublicWikidataArtistReference>(); let ambiguousArtists = 0;
  for (const [key, artist] of artists) {
    if (quarantined.has(key)) continue;
    const group = groups.get(key); if (!group) continue;
    if (group.qids.size !== 1 || group.mbids.size !== 1 || group.genres.size > 40) { ambiguousArtists++; continue; }
    const ref = { artist, artistKey: key, qid: [...group.qids][0], musicBrainzArtistId: [...group.mbids][0], label: group.label ?? artist,
      genres: [...group.genres].map(([qid, label]) => ({ qid, label })).sort((a, b) => compare(a.qid, b.qid)),
      querySha256: group.evidence[0].querySha256, observedAt: group.evidence[0].observedAt };
    references.push(ref); referenceMap.set(key, ref);
  }
  const direct = new Map<string, SongGroup>();
  if (options.directSongs) {
    const eligible = [...credits].flatMap(([creditKey, row]) => { const ref = referenceMap.get(wikidataArtistKey(row.artist)); return ref ? [{ creditKey, title: row.title, artistQid: ref.qid }] : []; });
    for (const batch of chunks(eligible)) {
      const result = await options.client.query(wikidataSongQuery(batch)), ev = provenance(result); queries.push(ev);
      for (const row of result.response.results.bindings) {
        const title = label(row.requested, 500), artist = entity(row.artist), work = entity(row.work);
        if (!title || !artist || !work) throw new Error('Invalid direct Wikidata song evidence.');
        const matched = batch.filter(v => v.artistQid === artist && songCreditKey({ title: v.title, artist: '' }) === songCreditKey({ title, artist: '' }));
        if (!matched.length) throw new Error('Unexpected direct Wikidata song credit.');
        for (const match of matched) {
          const group: SongGroup = direct.get(match.creditKey) ?? { works: new Set(), genres: new Map(), evidence: [] }; group.works.add(work);
          const genre = entity(row.genre), genreLabel = label(row.genreLabel); if (genre && genreLabel) group.genres.set(genre, genreLabel);
          if (!group.evidence.some(e => e.querySha256 === ev.querySha256)) group.evidence.push(ev); direct.set(match.creditKey, group);
        }
      }
    }
  }
  const genreIds = unique([...references.flatMap(v => v.genres.map(g => g.qid)), ...[...direct.values()].flatMap(v => [...v.genres.keys()])]);
  if (genreIds.length > 20_000) throw new Error('Too many Wikidata genre entities.');
  const resolvedGraph = await resolveWikidataGenreGraph(genreIds, options.client), graph = resolvedGraph.graph;
  queries.push(...resolvedGraph.queries);
  const graphParents = new Map<string, string[]>(), graphEvidence = new Map<string, WikidataQueryEvidence[]>();
  for (const edge of graph.edges) { const list = graphParents.get(edge.child) ?? []; list.push(edge.parent); graphParents.set(edge.child, list); }
  const ancestorEvidence = (root: string): WikidataQueryEvidence[] => {
    const cached = graphEvidence.get(root); if (cached) return cached;
    const seen = new Set<string>(), pending = [root], byQuery = new Map<string, WikidataQueryEvidence>();
    while (pending.length) {
      const id = pending.pop()!; if (seen.has(id)) continue; seen.add(id);
      if (seen.size > 4_000) throw new Error('Oversized Wikidata ancestor evidence.');
      const ev = resolvedGraph.evidenceByNode.get(id); if (ev) byQuery.set(ev.querySha256, ev);
      pending.push(...graphParents.get(id) ?? []);
    }
    const value = [...byQuery.values()]; graphEvidence.set(root, value); return value;
  };
  const classified: ReviewedCreditClassification[] = [], evidence: WikidataCreditEvidence[] = []; let ambiguousCredits = 0;
  for (const [creditKey, credit] of credits) {
    const artistKey = wikidataArtistKey(credit.artist), ref = referenceMap.get(artistKey);
    if (!ref) { if (groups.has(artistKey) && !quarantined.has(artistKey)) ambiguousCredits++; continue; }
    const song = direct.get(creditKey); if (song && (song.works.size !== 1 || song.genres.size > 40)) { ambiguousCredits++; continue; }
    const useSong = !!song?.genres.size, genres = useSong ? [...song!.genres].map(([qid, label]) => ({ qid, label })) : ref.genres;
    const mapped = classifyWikidataGenres(genres, graph); if (!mapped.genres.length && !mapped.styles.length) continue;
    const ids = useSong ? [[...song!.works][0], ref.qid] : [ref.qid], basis = useSong ? 'reviewed' as const : 'artist-fallback' as const;
    classified.push({ creditKey, genres: mapped.genres, styles: mapped.styles, moods: [], metadataEvidence: {
      ...(mapped.genres.length ? { genres: { basis, source: 'wikidata' as const, ids } } : {}),
      ...(mapped.styles.length ? { styles: { basis, source: 'wikidata' as const, ids } } : {}),
    } });
    evidence.push({ creditKey, basis: useSong ? 'direct-song' : 'artist-fallback', artistQid: ref.qid,
      ...(useSong ? { workQid: [...song!.works][0] } : {}), genres,
      queryEvidence: [...new Map([...groups.get(ref.artistKey)!.evidence, ...(useSong ? song!.evidence : []),
        ...genres.flatMap(g => ancestorEvidence(g.qid))].map(e => [e.querySha256, e])).values()] });
  }
  return { version: 1, source: 'wikidata', decision: 'candidate', licence: 'CC0-1.0', licenceUrl: WIKIDATA_LICENCE,
    artistReferences: references.sort((a, b) => compare(a.artistKey, b.artistKey)), credits: classified, evidence, genreGraph: graph, queries,
    unobservedArtistKeys: [...artists.keys()].filter(key => !observedArtists.has(key)).sort(compare),
    unobservedCreditKeys: [...credits].filter(([, credit]) => !observedArtists.has(wikidataArtistKey(credit.artist))).map(([key]) => key).sort(compare),
    providerCoverage: { mode: observedArtists.size === artists.size ? 'complete' : 'partial', selectedArtists: artists.size,
      observedArtists: observedArtists.size, unobservedArtists: artists.size - observedArtists.size,
      totalArtistBatches: artistBatches.length, observedArtistBatches: cachedArtistQueries.size + networkArtistBatches,
      cachedArtistBatches: cachedArtistQueries.size, networkArtistBatches, maxArtistBatches, maxNetworkArtistBatches,
      genreGraphComplete: true, genreEntitiesQueried: resolvedGraph.queriedNodes, genreBatchesQueried: resolvedGraph.queries.length },
    counts: { inputCredits: catalog.length, uniqueCredits: credits.size, uniqueArtists: artists.size, matchedArtists: references.length,
      observedArtists: observedArtists.size, unobservedArtists: artists.size - observedArtists.size,
      observedUnknownArtists: observedArtists.size - references.length - ambiguousArtists,
      ambiguousArtists, unknownArtists: artists.size - references.length - ambiguousArtists, ambiguousCredits,
      quarantinedArtists: quarantined.size, quarantinedArtistRows,
      classifiedCredits: classified.length, unknownCredits: credits.size - classified.length - ambiguousCredits } };
}
