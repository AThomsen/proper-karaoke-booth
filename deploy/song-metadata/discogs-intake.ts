import { spawn, execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { songCreditKey, type CatalogSong } from './enrichment-model';
import { mergePublicClassifications } from './discover-build';
import type { DiscogsBulkResult } from './discogs-bulk';
import { assertDiscoverReceiptsReconciled, validateDiscoverBundle } from './discover-publish';
import { parseDiscoverRefreshConfig } from './discover-refresh';
import { acquireKernelFileLock, KernelFileLockError, type KernelFileLock } from './operator-file-lock';
import { isOperatorEntrypoint } from './operator-entrypoint';

const MiB = 1024 ** 2;
const SHA = /^[a-f0-9]{64}$/;
const DECIMAL = /^[1-9][0-9]{0,18}$/;
const SOURCE_ID = /^[1-9][0-9]{0,17}$/;
const MAX_RETRIES = 12;
const RETRY_WINDOW = 2 * 3600_000;
const fixed = { stateDirectory: '/var/lib/tpv-discogs-extract', jobConfigFile: '/etc/tpv-discogs-extract/config.json',
  refreshConfigFile: '/etc/tpv-discover-refresh/config.json' };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const int = (value: unknown, low: number, high: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
const sha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value);
const iso = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const canonicalPath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && resolve(value) === value &&
  value.length <= 4096 && !/[\p{Cc}\p{Cs}]/u.test(value);
function canonical(value: unknown): string {
  const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted) : object(item) ?
    Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted(item[key])])) : item;
  // Match the supervisor's Python sort_keys/ensure_ascii receipt and input-key encoding.
  return JSON.stringify(sorted(value)).replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
}
function parse(data: Buffer, canonicalEncoding = false): unknown {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  if (canonicalEncoding && canonical(value) !== data.toString('utf8')) fail('INVALID_RECEIPT');
  return value;
}
export class DiscogsIntakeError extends Error {
  constructor(readonly code: string) { super(code); }
}
function fail(code: string): never { throw new DiscogsIntakeError(code); }
const codeOf = (error: unknown) => error instanceof DiscogsIntakeError ? error.code : 'INTAKE_FAILED';
type Worker = { uid: number; gid: number };
type Pin = { path: string; data: Buffer; sha256: string; info: Stats; assertCurrent(): Promise<void> };
function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
async function directory(path: string, uid = 0, mode?: number) {
  if (!canonicalPath(path)) fail('UNSAFE_PATH');
  let current: string = sep;
  for (const component of path.split(sep).filter(Boolean)) {
    current = join(current, component);
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, uid].includes(info.uid) || info.mode & 0o022) fail('UNSAFE_DIRECTORY');
  }
  const info = await lstat(path);
  if (info.uid !== uid || mode !== undefined && (info.mode & 0o777) !== mode || await realpath(path) !== path) fail('UNSAFE_DIRECTORY');
  return info;
}
async function pin(path: string, maximum: number, options: { uid?: number; gid?: number; mode?: number; ancestorUid?: number } = {}): Promise<Pin> {
  if (!canonicalPath(path)) fail('UNSAFE_PATH');
  await directory(dirname(path), options.ancestorUid ?? options.uid ?? 0);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== (options.uid ?? 0) || info.mode & 0o022 ||
        options.gid !== undefined && info.gid !== options.gid || options.mode !== undefined && (info.mode & 0o777) !== options.mode ||
        info.size < 1 || info.size > maximum) fail('UNSAFE_FILE');
    const data = Buffer.alloc(info.size + 1); let length = 0;
    while (length < data.length) { const result = await handle.read(data, length, data.length - length, length); if (!result.bytesRead) break; length += result.bytesRead; }
    if (length !== info.size || !same(info, await handle.stat()) || !same(info, await lstat(path))) fail('INPUT_DRIFT');
    const bytes = data.subarray(0, length), sha256 = hash(bytes);
    return { path, data: bytes, sha256, info, async assertCurrent() {
      await directory(dirname(path), options.ancestorUid ?? options.uid ?? 0);
      const current = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!same(info, await current.stat()) || !same(info, await lstat(path))) fail('INPUT_DRIFT');
        const digest = createHash('sha256'); const chunk = Buffer.alloc(MiB); let offset = 0;
        for (;;) { const result = await current.read(chunk, 0, chunk.length, offset); if (!result.bytesRead) break;
          offset += result.bytesRead; if (offset > info.size) fail('INPUT_DRIFT'); digest.update(chunk.subarray(0, result.bytesRead)); }
        if (offset !== info.size || digest.digest('hex') !== sha256 || !same(info, await current.stat()) || !same(info, await lstat(path))) fail('INPUT_DRIFT');
      } finally { await current.close(); }
    } };
  } finally { await handle.close(); }
}
async function optionalPin(path: string, maximum = 65536): Promise<Pin | undefined> {
  try { return await pin(path, maximum, { mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function absent(path: string) { if (await lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) fail('PRIOR_REFRESH_UNCONFIRMED'); }
async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
async function writeNew(path: string, data: Buffer, mode = 0o600, gid = 0) {
  await directory(dirname(path));
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(data); await handle.chown(0, gid); await handle.chmod(mode); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(dirname(path));
}
async function replaceJSON(path: string, value: unknown) {
  const temporary = join(dirname(path), '.' + randomBytes(12).toString('hex') + '.tmp');
  await writeNew(temporary, json(value));
  try { await rename(temporary, path); await syncDirectory(dirname(path)); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

/** An actual clean-group UID switch proves the service can traverse and read each sealed file. No credentials or network. */
export function validDiscoverReadProofIdentity(value: unknown, worker: Worker): boolean {
  return object(value) && value.uid === worker.uid && value.gid === worker.gid &&
    Array.isArray(value.groups) && value.groups.length === 1 && value.groups[0] === worker.gid &&
    object(value.capabilities) && keys(value.capabilities, ['CapEff', 'CapPrm', 'CapAmb']) &&
    Object.values(value.capabilities).every(mask => mask === '0000000000000000');
}
export async function proveDiscoverReadAccess(files: readonly { path: string; sha256: string; bytes: number }[], worker: Worker,
  options: { signal?: AbortSignal; timeoutMs?: number; /** In-process fixture observer, never exposed by the fixed CLI. */ onReady?: (pid: number) => void } = {}) {
  if (process.getuid?.() !== 0 || !int(worker.uid, 1, 0xffffffff) || !int(worker.gid, 1, 0xffffffff) || !files.length || files.length > 60000 ||
      files.some(file => !canonicalPath(file.path) || !sha(file.sha256) || !int(file.bytes, 1, 128 * MiB)) || !int(options.timeoutMs ?? 30000, 1, 30000)) fail('INVALID_WORKER');
  const input = JSON.stringify(files);
  if (Buffer.byteLength(input) > 16 * MiB || options.signal?.aborted) fail('WORKER_READ_DENIED');
  const program = `const fs=require('node:fs'),crypto=require('node:crypto');process.setgroups([]);process.setgid(Number(process.argv[1]));process.setuid(Number(process.argv[2]));const capabilities=()=>{const status=fs.readFileSync('/proc/self/status','utf8'),caps={};for(const name of ['CapEff','CapPrm','CapAmb']){const rows=[...status.matchAll(new RegExp('^'+name+':\\\\s+([0-9a-f]{16})$','gm'))];if(rows.length!==1||rows[0][1]!=='0000000000000000')process.exit(3);caps[name]=rows[0][1]}return caps};const identity=()=>({uid:process.getuid(),gid:process.getgid(),groups:process.getgroups(),capabilities:capabilities()});process.stdout.write(JSON.stringify({phase:'ready',...identity()})+'\\n');let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>{input+=x;if(input.length>16*1024*1024)process.exit(2)});process.stdin.on('end',()=>{try{const files=JSON.parse(input);for(const f of files){const fd=fs.openSync(f.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);try{const a=fs.fstatSync(fd);if(!a.isFile()||a.size!==f.bytes||a.nlink!==1)throw Error();const h=crypto.createHash('sha256'),b=Buffer.alloc(1048576);let n,total=0;while((n=fs.readSync(fd,b,0,b.length,null))){total+=n;if(total>f.bytes)throw Error();h.update(b.subarray(0,n))}const z=fs.fstatSync(fd);if(total!==f.bytes||h.digest('hex')!==f.sha256||a.ino!==z.ino||a.dev!==z.dev||a.size!==z.size||a.mtimeMs!==z.mtimeMs||a.ctimeMs!==z.ctimeMs)throw Error()}finally{fs.closeSync(fd)}}process.stdout.write(JSON.stringify({phase:'complete',...identity(),files:files.length})+'\\n')}catch{process.exitCode=1}})`;
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--input-type=commonjs', '-e', program, String(worker.gid), String(worker.uid)],
      { env: { LANG: 'C.UTF-8', TZ: 'UTC' }, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'], killSignal: 'SIGKILL' });
    let output = '', ready = false, failed = false;
    // CAP_KILL is required after the child drops UID. Never settle until close has reaped it.
    const cancel = () => { if (failed) return; failed = true; if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
    const timer = setTimeout(cancel, options.timeoutMs ?? 30000);
    const identity = (value: unknown) => validDiscoverReadProofIdentity(value, worker);
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString('utf8'); if (output.length > 4096) return cancel();
      if (!ready && output.includes('\n')) {
        try {
          const value: unknown = JSON.parse(output.slice(0, output.indexOf('\n')));
          if (!identity(value) || !object(value) || value.phase !== 'ready' || !child.pid) return cancel();
          ready = true; options.onReady?.(child.pid);
          if (!failed) child.stdin.end(input);
        } catch { cancel(); }
      }
    });
    child.stdin.on('error', cancel); child.on('error', cancel);
    child.on('close', code => {
      clearTimeout(timer); options.signal?.removeEventListener('abort', cancel);
      const deny = () => reject(new DiscogsIntakeError('WORKER_READ_DENIED'));
      if (failed) return deny();
      try { const lines = output.split('\n');
        if (lines.length !== 3 || lines[2] !== '') return deny();
        const result: unknown = JSON.parse(lines[1]);
        if (code !== 0 || !ready || !identity(result) || !object(result) || result.phase !== 'complete' || result.files !== files.length) return deny();
        accept();
      } catch { deny(); }
    });
  });
}

type Pending = { version: 1; inputKey: string; attempt: number; terminalPath: string; terminalSha256: string };
type IntakeOptions = { stateDirectory: string; jobConfigFile: string; refreshConfigFile: string; worker: Worker;
  now?: () => Date; beforeLock?: () => Promise<void>; beforeRename?: () => Promise<void>; afterRename?: () => Promise<void> };
type IntakeOutcome = { version: 1; status: 'admitted' | 'busy' | 'held' | 'unconfirmed' | 'closed' | 'absent'; code?: string;
  inputKey?: string; attempt?: number; busyAttempts?: number; configSha256?: string };
function pendingValue(value: unknown, state: string): Pending {
  if (!object(value) || !keys(value, ['version', 'inputKey', 'attempt', 'terminalPath', 'terminalSha256']) || value.version !== 1 || !sha(value.inputKey) ||
      !int(value.attempt, 1, 1000) || !sha(value.terminalSha256) || value.terminalPath !== join(state, value.inputKey, 'attempt-' + value.attempt, 'terminal.json')) fail('INVALID_PENDING');
  return value as Pending;
}
function jobConfig(value: unknown) {
  const required = ['version', 'attempt', 'gzipFile', 'gzipSha256', 'gzipBytes', 'catalogFile', 'catalogSha256', 'catalogBytes', 'dumpDate', 'catalogRevision', 'mountUuid', 'nodeSha256', 'extractorSha256'];
  if (!object(value) || Object.keys(value).some(key => ![...required, 'timeoutSeconds'].includes(key)) || required.some(key => !Object.hasOwn(value, key)) ||
      value.version !== 1 || !int(value.attempt, 1, 1000) || !canonicalPath(value.gzipFile) || !canonicalPath(value.catalogFile) ||
      !['gzipSha256', 'catalogSha256', 'nodeSha256', 'extractorSha256'].every(key => sha(value[key])) ||
      !int(value.gzipBytes, 1, 16 * 1024 ** 3) || !int(value.catalogBytes, 1, 64 * MiB) ||
      typeof value.catalogRevision !== 'string' || !DECIMAL.test(value.catalogRevision) || typeof value.dumpDate !== 'string' ||
      !/^20\d\d-\d\d-\d\d$/.test(value.dumpDate) || !iso(value.dumpDate + 'T00:00:00.000Z') ||
      typeof value.mountUuid !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.mountUuid) ||
      !value.gzipFile.startsWith('/mnt/TPV-App-Storage/') || value.gzipFile.slice(value.gzipFile.lastIndexOf('/') + 1) !== value.gzipSha256 + '.xml.gz' || value.gzipFile === value.catalogFile ||
      value.timeoutSeconds !== undefined && !int(value.timeoutSeconds, 1, 21600)) fail('INVALID_JOB_CONFIG');
  return value as Record<string, unknown> & { catalogFile: string; catalogBytes: number; catalogSha256: string; attempt: number; dumpDate: string;
    gzipSha256: string; gzipBytes: number; catalogRevision: string };
}
function terminalValue(value: unknown, pending: Pending, config: ReturnType<typeof jobConfig>, worker: Worker, now: number) {
  if (!object(value) || !keys(value, ['version', 'status', 'startedAt', 'inputKey', 'attempt', 'inputs', 'configSha256', 'deadlineSeconds', 'child', 'supervisorSignal', 'evidence', 'verification', 'finishedAt', 'durationMs']) ||
      value.version !== 1 || value.status !== 'completed' || value.inputKey !== pending.inputKey || value.attempt !== pending.attempt || config.attempt !== pending.attempt ||
      !iso(value.startedAt) || !iso(value.finishedAt) || Date.parse(value.startedAt) > Date.parse(value.finishedAt) || Date.parse(value.finishedAt) > now + 2000 ||
      !int(value.durationMs, 0, 21660_000) || value.configSha256 !== hash(canonical(config)) || value.supervisorSignal !== null ||
      value.deadlineSeconds !== (config.timeoutSeconds ?? 21600) || !object(value.inputs) || !keys(value.inputs,
        ['gzipSha256', 'gzipBytes', 'catalogSha256', 'catalogBytes', 'dumpDate', 'catalogRevision', 'nodeSha256', 'extractorSha256']) ||
      Object.entries(value.inputs).some(([key, item]) => item !== config[key]) || hash(canonical(value.inputs)) !== pending.inputKey ||
      !object(value.child) || !keys(value.child, ['returnCode', 'reason', 'summary', 'lastProgress', 'progressRecords', 'progressBytes', 'verifiedPhase']) ||
      value.child.returnCode !== 0 || value.child.reason !== null || value.child.verifiedPhase !== true || !object(value.child.summary) ||
      value.child.summary.compressedBytes !== config.gzipBytes || !sha(value.child.summary.outputSha256) || !object(value.child.lastProgress) || value.child.lastProgress.phase !== 'complete' ||
      !int(value.child.progressRecords, 1, 1000000) || !int(value.child.progressBytes, 1, 16 * MiB) ||
      !object(value.verification) || !keys(value.verification, ['streamComplete', 'gzipAndXmlComplete', 'fullCompressedSha256', 'sourceFdConsumedBytes', 'inputMetadataUnchanged', 'outputSha256Matches']) ||
      value.verification.streamComplete !== true || value.verification.gzipAndXmlComplete !== true || value.verification.fullCompressedSha256 !== config.gzipSha256 ||
      value.verification.sourceFdConsumedBytes !== config.gzipBytes || value.verification.inputMetadataUnchanged !== true || value.verification.outputSha256Matches !== true ||
      !object(value.evidence) || !keys(value.evidence, ['path', 'sha256', 'bytes', 'uid', 'gid', 'mode']) ||
      value.evidence.path !== join(dirname(pending.terminalPath), 'evidence.json') || value.evidence.sha256 !== value.child.summary.outputSha256 ||
      !int(value.evidence.bytes, 1, 128 * MiB) || value.evidence.uid !== 0 || value.evidence.gid !== worker.gid || value.evidence.mode !== '0440') fail('INVALID_TERMINAL');
  return { finishedAt: value.finishedAt, evidence: value.evidence as { path: string; sha256: string; bytes: number }, summary: value.child.summary };
}
function catalogRows(data: Buffer): CatalogSong[] {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data); const lines = text.split('\n'); if (lines.at(-1) === '') lines.pop();
  if (!lines.length || lines.length > 250000) fail('INVALID_CATALOG');
  const seen = new Set<string>();
  return lines.map(line => {
    if (Buffer.byteLength(line) > 8192) fail('INVALID_CATALOG');
    const value = JSON.parse(line) as unknown;
    if (!object(value) || !keys(value, ['videoId', 'title', 'artist']) || typeof value.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(value.videoId) || seen.has(value.videoId) ||
        ![value.title, value.artist].every(item => typeof item === 'string' && item.length <= 500 && !/[\p{Cc}\p{Cs}]/u.test(item))) fail('INVALID_CATALOG');
    seen.add(value.videoId); return value as CatalogSong;
  });
}
function validateEvidence(data: Buffer, config: ReturnType<typeof jobConfig>, catalog: CatalogSong[], summary: Record<string, unknown>): DiscogsBulkResult {
  const value = parse(data);
  const officialUrl = (input: unknown) => {
    if (typeof input !== 'string') return false;
    try { const url = new URL(input); return url.protocol === 'https:' && url.hostname === 'data.discogs.com' && !url.port && !url.username && !url.password && !url.hash &&
      url.pathname === '/' && [...url.searchParams].length === 1 && url.searchParams.get('download') ===
        'data/' + config.dumpDate.slice(0, 4) + '/discogs_' + config.dumpDate.replaceAll('-', '') + '_releases.xml.gz'; }
    catch { return false; }
  };
  // The extractor writes one compact JSON object. This rejects duplicate/escaped duplicate fields before policy parsing.
  if (!json(value).equals(data) || !object(value) || !keys(value, ['version', 'source', 'scope', 'decision', 'provenance', 'counts', 'candidates']) ||
      value.version !== 1 || value.source !== 'discogs-bulk' || value.scope !== 'release-context' || value.decision !== 'candidate' || !object(value.provenance) ||
      !keys(value.provenance, ['dumpDate', 'sha256', 'sourceUrl', 'catalogRevision', 'compressedBytes', 'licence', 'licenceUrl', 'catalogSha256']) ||
      value.provenance.dumpDate !== config.dumpDate || value.provenance.sha256 !== config.gzipSha256 || value.provenance.catalogRevision !== config.catalogRevision ||
      value.provenance.compressedBytes !== config.gzipBytes || value.provenance.licence !== 'CC0-1.0' || value.provenance.licenceUrl !== 'https://data.discogs.com/' ||
      !officialUrl(value.provenance.sourceUrl) ||
      !object(value.counts) || !keys(value.counts, ['catalogEntries', 'catalogGroups', 'observedReleases', 'eligibleReleases', 'matchedReleases', 'candidateGroups', 'ambiguousGroups', 'unknownGroups', 'dropped']) ||
      !object(value.counts.dropped) || Object.values(value.counts.dropped).some(count => !int(count, 0, Number.MAX_SAFE_INTEGER)) ||
      !Array.isArray(value.candidates) || value.candidates.length > 250000) fail('INVALID_EVIDENCE');
  const source = createHash('sha256');
  for (const row of [...catalog].sort((a, b) => a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0)) source.update(JSON.stringify([row.videoId, row.artist, row.title]) + '\n');
  const groups = new Map<string, string[]>();
  for (const row of catalog) { const key = songCreditKey(row), group = groups.get(key) ?? []; group.push(row.videoId); groups.set(key, group); }
  if (value.provenance.catalogSha256 !== source.digest('hex') || value.counts.catalogEntries !== catalog.length || value.counts.catalogGroups !== groups.size ||
      value.counts.candidateGroups !== value.candidates.length || value.counts.unknownGroups !== groups.size - value.candidates.length ||
      !int(value.counts.ambiguousGroups, 0, groups.size) || value.counts.ambiguousGroups > Number(value.counts.unknownGroups)) fail('INVALID_EVIDENCE');
  for (const field of ['catalogEntries', 'catalogGroups', 'observedReleases', 'eligibleReleases', 'matchedReleases', 'candidateGroups', 'ambiguousGroups', 'unknownGroups'])
    if (!int(value.counts[field], 0, Number.MAX_SAFE_INTEGER) || value.counts[field] !== summary[field]) fail('COUNT_MISMATCH');
  if (canonical(value.counts.dropped) !== canonical(summary.dropped)) fail('COUNT_MISMATCH');
  for (const candidate of value.candidates) {
    if (!object(candidate) || !keys(candidate, ['artist', 'title', 'videoIds', 'scope', 'decision', 'genres', 'styles', 'agreement', 'genreMasterCount', 'styleMasterCount', 'support']) ||
        typeof candidate.artist !== 'string' || typeof candidate.title !== 'string' || !Array.isArray(candidate.videoIds) ||
        !['single-context', 'distinct-master-agreement'].includes(String(candidate.agreement)) || !int(candidate.genreMasterCount, 0, 32) || !int(candidate.styleMasterCount, 0, 32) ||
        !Array.isArray(candidate.support) || candidate.support.some(row => !object(row) || !keys(row, ['releaseId', 'masterId', 'releaseTitle', 'released', 'artistId', 'artistCredit', 'trackTitle', 'trackPosition', 'genres', 'styles']) ||
          typeof row.releaseId !== 'string' || !SOURCE_ID.test(row.releaseId) || !(row.masterId === null || typeof row.masterId === 'string' && SOURCE_ID.test(row.masterId)) ||
          typeof row.artistId !== 'string' || !SOURCE_ID.test(row.artistId) || ![row.releaseTitle, row.trackPosition].every(text => typeof text === 'string' && text.length <= 500 && !/[\p{Cc}\p{Cs}]/u.test(text)) ||
          !(row.released === null || typeof row.released === 'string' && row.released.length <= 64 && !/[\p{Cc}\p{Cs}]/u.test(row.released)))) fail('INVALID_EVIDENCE');
    const expected = groups.get(songCreditKey(candidate as { artist: string; title: string }));
    if (!expected || canonical([...expected].sort()) !== canonical([...candidate.videoIds].sort())) fail('CATALOG_SCOPE_MISMATCH');
  }
  const result = value as unknown as DiscogsBulkResult;
  mergePublicClassifications(catalog.map(row => ({ youtubeId: row.videoId, title: row.title, artist: row.artist })), { discogs: result });
  return result;
}

/** Root-only evidence admission. It neither publishes an edition nor starts a provider/service. CLI paths are fixed. */
export async function intakeDiscogsResult(options: IntakeOptions): Promise<IntakeOutcome> {
  if (process.getuid?.() !== 0) fail('ROOT_REQUIRED');
  if (!int(options.worker.uid, 1, 0xffffffff) || !int(options.worker.gid, 1, 0xffffffff)) fail('INVALID_WORKER');
  await directory(options.stateDirectory, 0, 0o711);
  const intake = await acquireKernelFileLock(join(options.stateDirectory, 'intake.flock'));
  let extraction: KernelFileLock | undefined, refresh: KernelFileLock | undefined;
  const pendingPath = join(options.stateDirectory, 'intake-pending.json'), closedPath = join(options.stateDirectory, 'intake-closed.json');
  const retryPath = join(options.stateDirectory, 'intake-retry.json');
  let pending: Pending | undefined, renameAttempted = false, receipt: string | undefined;
  const now = () => options.now?.() ?? new Date();
  try {
    if (await optionalPin(closedPath)) return { version: 1, status: 'closed' };
    const pendingPin = await optionalPin(pendingPath); if (!pendingPin) return { version: 1, status: 'absent' };
    pending = pendingValue(parse(pendingPin.data, true), options.stateDirectory);
    const jobPin = await pin(options.jobConfigFile, 8192, { mode: 0o600 }), config = jobConfig(parse(jobPin.data));
    const terminalPin = await pin(pending.terminalPath, 65536, { mode: 0o600 });
    if (terminalPin.sha256 !== pending.terminalSha256) fail('TERMINAL_PIN_MISMATCH');
    const terminal = terminalValue(parse(terminalPin.data, true), pending, config, options.worker, now().getTime());
    const deadline = Date.parse(terminal.finishedAt) + RETRY_WINDOW;
    const retryPin = await optionalPin(retryPath), retry = retryPin ? parse(retryPin.data) : undefined;
    if (retry !== undefined && (!object(retry) || !keys(retry, ['version', 'inputKey', 'attempt', 'terminalSha256', 'deadline', 'busyAttempts', 'lastBusyAt']) ||
        retry.version !== 1 || retry.inputKey !== pending.inputKey || retry.attempt !== pending.attempt || retry.terminalSha256 !== pending.terminalSha256 ||
        retry.deadline !== deadline || !int(retry.busyAttempts, 1, MAX_RETRIES) || !iso(retry.lastBusyAt))) fail('INVALID_RETRY');
    const busyAttempts = object(retry) ? Number(retry.busyAttempts) : 0;
    if (now().getTime() >= deadline || busyAttempts >= MAX_RETRIES) fail('RETRY_EXHAUSTED');
    const evidence = await pin(terminal.evidence.path, 128 * MiB, { mode: 0o440, gid: options.worker.gid });
    if (evidence.sha256 !== terminal.evidence.sha256 || evidence.data.length !== terminal.evidence.bytes) fail('EVIDENCE_PIN_MISMATCH');
    const catalog = await pin(config.catalogFile, 64 * MiB);
    if (catalog.sha256 !== config.catalogSha256 || catalog.data.length !== config.catalogBytes) fail('CATALOG_PIN_MISMATCH');
    validateEvidence(evidence.data, config, catalogRows(catalog.data), terminal.summary);
    await proveDiscoverReadAccess([{ path: evidence.path, sha256: evidence.sha256, bytes: evidence.data.length }], options.worker);
    const configPin = await pin(options.refreshConfigFile, 8192, { mode: 0o640, gid: options.worker.gid });
    const oldConfig = parseDiscoverRefreshConfig(parse(configPin.data));
    await directory(oldConfig.stateDirectory, options.worker.uid, 0o700);
    await options.beforeLock?.();
    try {
      extraction = await acquireKernelFileLock(join(options.stateDirectory, 'extract.flock'));
      const lockFile = join(oldConfig.stateDirectory, 'refresh.flock'), lockInfo = await lstat(lockFile);
      // The worker must retain ownership. A root-created 0600 lock would block its next normal refresh.
      if (!lockInfo.isFile() || lockInfo.isSymbolicLink() || lockInfo.uid !== options.worker.uid || lockInfo.nlink !== 1 || lockInfo.size !== 0 || (lockInfo.mode & 0o777) !== 0o600) fail('UNSAFE_REFRESH_LOCK');
      refresh = await acquireKernelFileLock(lockFile, { expectedOwnerUid: options.worker.uid });
    } catch (error) {
      if (!(error instanceof KernelFileLockError && error.code === 'BUSY')) throw error;
      await pendingPin.assertCurrent(); await terminalPin.assertCurrent();
      const count = busyAttempts + 1;
      await replaceJSON(retryPath, { version: 1, inputKey: pending.inputKey, attempt: pending.attempt, terminalSha256: pending.terminalSha256, deadline,
        busyAttempts: count, lastBusyAt: now().toISOString() });
      if (count >= MAX_RETRIES || now().getTime() >= deadline) fail('RETRY_EXHAUSTED');
      return { version: 1, status: 'busy', inputKey: pending.inputKey, attempt: pending.attempt, busyAttempts: count };
    }
    await intake.assertHeld(); await extraction.assertHeld(); await refresh.assertHeld();
    for (const pinned of [pendingPin, jobPin, terminalPin, configPin, evidence, catalog]) await pinned.assertCurrent();
    if (now().getTime() >= deadline) fail('RETRY_EXHAUSTED');
    for (const name of ['refresh-pending.json', 'staged-hold.json']) await absent(join(oldConfig.stateDirectory, name));
    const work = join(oldConfig.stateDirectory, 'work'); await directory(work, options.worker.uid, 0o700);
    if ((await readdir(work)).length) fail('PRIOR_REFRESH_UNCONFIRMED');
    const receipts = join(oldConfig.stateDirectory, 'promotion-receipts');
    await assertDiscoverReceiptsReconciled(receipts, { outputRoot: oldConfig.publicDirectory, expectedOwnerUid: options.worker.uid });
    const readable = [];
    for (const name of await readdir(receipts)) for (const file of await readdir(join(receipts, name))) {
      const filePath = join(receipts, name, file), info = await lstat(filePath);
      const checked = await pin(filePath, file === 'prior-legacy-v1.json' ? 12 * MiB : 65536,
        { uid: info.uid, ancestorUid: options.worker.uid });
      readable.push({ path: checked.path, sha256: checked.sha256, bytes: checked.data.length });
    }
    const installed = await validateDiscoverBundle(oldConfig.publicDirectory, { expectedOwnerUid: options.worker.uid, allowUnreferencedFiles: true });
    readable.push({ path: configPin.path, sha256: configPin.sha256, bytes: configPin.data.length },
      { path: join(oldConfig.publicDirectory, 'discover-manifest-v1.json'), sha256: installed.manifestSha256, bytes: installed.manifestData.length },
      ...installed.manifest.parts.map(part => ({ path: join(oldConfig.publicDirectory, part.file), sha256: part.sha256, bytes: part.bytes })));
    await proveDiscoverReadAccess(readable, options.worker);
    // The dated extraction and the current public catalog are deliberately allowed to have different revisions.
    const nextConfig = { ...oldConfig, discogsEvidenceFile: evidence.path }, nextBytes = json(nextConfig), nextHash = hash(nextBytes);
    const receiptRoot = join(options.stateDirectory, 'intake-receipts');
    try { await mkdir(receiptRoot, { mode: 0o700 }); await syncDirectory(options.stateDirectory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await directory(receiptRoot, 0, 0o700);
    receipt = join(receiptRoot, pending.inputKey + '-attempt-' + pending.attempt);
    try { await mkdir(receipt, { mode: 0o700 }); await syncDirectory(receiptRoot); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('PRIOR_INTAKE_UNCONFIRMED'); throw error; }
    await writeNew(join(receipt, 'prior-config.json'), configPin.data);
    await writeNew(join(receipt, 'intent.json'), json({ version: 1, createdAt: now().toISOString(), inputKey: pending.inputKey, attempt: pending.attempt,
      terminalSha256: terminalPin.sha256, evidenceSha256: evidence.sha256, priorConfigSha256: configPin.sha256, nextConfigSha256: nextHash,
      installedManifestSha256: installed.manifestSha256, installedCatalogRevision: installed.manifest.catalogRevision, sourceCatalogRevision: config.catalogRevision }));
    const temporary = join(dirname(options.refreshConfigFile), '.discogs-intake-' + randomBytes(12).toString('hex') + '.tmp');
    await writeNew(temporary, nextBytes, 0o640, options.worker.gid);
    try {
      await options.beforeRename?.();
      for (const pinned of [pendingPin, jobPin, terminalPin, configPin, evidence, catalog]) await pinned.assertCurrent();
      await intake.assertHeld(); await extraction.assertHeld(); await refresh.assertHeld();
      if (now().getTime() >= deadline) fail('RETRY_EXHAUSTED');
      renameAttempted = true;
      await rename(temporary, options.refreshConfigFile); await syncDirectory(dirname(options.refreshConfigFile));
      await options.afterRename?.();
      const confirmed = await pin(options.refreshConfigFile, 8192, { mode: 0o640, gid: options.worker.gid });
      if (!confirmed.data.equals(nextBytes)) fail('CONFIG_UNCONFIRMED');
      await writeNew(join(receipt, 'outcome.json'), json({ version: 1, status: 'admitted', confirmedAt: now().toISOString(), inputKey: pending.inputKey,
        attempt: pending.attempt, configSha256: nextHash, evidenceSha256: evidence.sha256, nextRefresh: 'normal-timer' }));
      await pendingPin.assertCurrent(); await unlink(pendingPath);
      if (retryPin) { await retryPin.assertCurrent(); await unlink(retryPath); }
      await syncDirectory(options.stateDirectory);
      return { version: 1, status: 'admitted', inputKey: pending.inputKey, attempt: pending.attempt, configSha256: nextHash };
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  } catch (error) {
    const code = renameAttempted ? 'POST_RENAME_UNCONFIRMED' : codeOf(error);
    const outcome: IntakeOutcome = { version: 1, status: renameAttempted ? 'unconfirmed' : 'held', code,
      ...(pending ? { inputKey: pending.inputKey, attempt: pending.attempt } : {}) };
    await replaceJSON(closedPath, { ...outcome, closedAt: now().toISOString(), ...(receipt ? { receiptDirectory: receipt } : {}) });
    return outcome;
  } finally { await refresh?.close(); await extraction?.close(); await intake.close(); }
}

async function main() {
  if (process.argv.length !== 2 || process.getuid?.() !== 0) fail(process.getuid?.() !== 0 ? 'ROOT_REQUIRED' : 'INVALID_ARGUMENTS');
  const { stdout } = await promisify(execFile)('/usr/bin/getent', ['passwd', 'tpv-discover-refresh'], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 5000, maxBuffer: 2048 });
  const fields = stdout.trim().split(':');
  if (fields.length !== 7 || fields[0] !== 'tpv-discover-refresh' || !/^\d+$/.test(fields[2]) || !/^\d+$/.test(fields[3])) fail('INVALID_WORKER');
  const outcome = await intakeDiscogsResult({ ...fixed, worker: { uid: Number(fields[2]), gid: Number(fields[3]) } });
  console.log(JSON.stringify(outcome));
  if (['held', 'unconfirmed', 'closed'].includes(outcome.status)) process.exitCode = 1;
}
if (isOperatorEntrypoint(import.meta.url, 'discogs-intake')) void main().catch(error => {
  console.error(JSON.stringify({ version: 1, status: 'held', code: codeOf(error) })); process.exitCode = 1;
});
