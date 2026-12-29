import { isOperatorEntrypoint } from './operator-entrypoint';
/** Linux operator cache. Fixed official metadata only; no database or public publication. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, link, statfs, unlink, rename, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { acquireKernelFileLock, type KernelFileLock } from './operator-file-lock';

const GIB = 1024 ** 3, MIN_FREE = 10 * GIB, PROGRESS = 64 * 1024 ** 2, DEADLINE = 6 * 60 * 60_000;
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export type BulkPin = { date: string; sha256: string; bytes: number };
type Json = Record<string, unknown>;
function requireValue(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function discogsDumpUrl(pin: BulkPin): string {
  const date = /^20\d{2}-\d{2}-01$/.test(pin.date) ? new Date(pin.date) : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== pin.date ||
      !/^[0-9a-f]{64}$/.test(pin.sha256) || !Number.isSafeInteger(pin.bytes) || pin.bytes < 1 || pin.bytes > 16 * GIB)
    throw new Error('Invalid official metadata dump pin.');
  return 'https://data.discogs.com/?' + new URLSearchParams({ download:
    'data/' + pin.date.slice(0, 4) + '/discogs_' + pin.date.replaceAll('-', '') + '_releases.xml.gz' });
}
async function exists(file: string) { try { return await lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } }
function same(a: Stats, b: Stats) { return a.dev === b.dev && a.ino === b.ino; }
function privateFile(info: Stats, links = 1) {
  requireValue(info.isFile() && info.nlink === links && info.uid === process.getuid!() && (info.mode & 0o077) === 0,
    'Metadata cache file must be an owned private single-link regular file.');
}
async function pathMatches(file: FileHandle, path: string, size?: number, links = 1) {
  const descriptor = await file.stat(), named = await lstat(path); privateFile(descriptor, links); privateFile(named, links);
  requireValue(same(descriptor, named) && !named.isSymbolicLink() && (size === undefined || descriptor.size === size), 'Metadata cache file identity changed.');
  return descriptor;
}
async function optionalFile(path: string, writable = false) {
  try { return await open(path, writable ? constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK : READ); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function boundedJson(path: string, signal: AbortSignal): Promise<Json | undefined> {
  signal.throwIfAborted(); const file = await optionalFile(path); if (!file) return;
  try {
    const before = await pathMatches(file, path); requireValue(before.size <= 4096, 'Metadata receipt exceeds its bound.');
    const bytes = Buffer.alloc(4097); let size = 0;
    while (size < bytes.length) { signal.throwIfAborted(); const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
    const after = await pathMatches(file, path);
    requireValue(size <= 4096 && size === before.size && after.size === before.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
      'Metadata receipt changed during its bounded read.');
    const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    requireValue(result && typeof result === 'object' && !Array.isArray(result), 'Invalid metadata receipt.');
    return result as Json;
  } finally { await file.close(); }
}
async function hashFile(file: FileHandle, path: string, expected: number, signal: AbortSignal, links = 1,
  onProgress?: (counts: { bytes: number; expected: number }) => void) {
  signal.throwIfAborted(); const before = await pathMatches(file, path, expected, links), hash = createHash('sha256'), block = Buffer.alloc(1024 * 1024);
  let offset = 0;
  while (offset < expected) {
    signal.throwIfAborted(); const read = await file.read(block, 0, Math.min(block.length, expected - offset), offset);
    requireValue(read.bytesRead > 0, 'Metadata file ended during verification.'); hash.update(block.subarray(0, read.bytesRead)); offset += read.bytesRead;
    onProgress?.({ bytes: offset, expected });
  }
  signal.throwIfAborted(); const after = await pathMatches(file, path, expected, links);
  requireValue(before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, 'Metadata file changed during verification.');
  return hash.digest('hex');
}
function matchesPin(value: Json, pin: BulkPin, url: string, complete: boolean) {
  const fields = complete ? ['version', 'url', 'date', 'sha256', 'bytes', 'licence', 'licenceUrl', 'completedAt', 'resumedFrom', 'reconciled'] :
    ['version', 'url', 'date', 'sha256', 'expectedBytes', 'etag', 'licence', 'licenceUrl'];
  return Object.keys(value).every(key => fields.includes(key)) && value.version === 1 && value.url === url && value.date === pin.date && value.sha256 === pin.sha256 &&
    value[complete ? 'bytes' : 'expectedBytes'] === pin.bytes && value.licence === 'CC0-1.0' &&
    (value.licenceUrl === undefined || value.licenceUrl === 'https://data.discogs.com/') &&
    (complete ? value.reconciled === undefined || typeof value.reconciled === 'boolean' :
      value.etag === undefined || typeof value.etag === 'string' && /^[\x20-\x7e]{1,256}$/.test(value.etag));
}
function receiptValid(value: Json, pin: BulkPin, url: string) {
  return matchesPin(value, pin, url, true) && typeof value.completedAt === 'string' && Number.isFinite(Date.parse(value.completedAt)) &&
    Number.isSafeInteger(value.resumedFrom) && Number(value.resumedFrom) >= 0 && Number(value.resumedFrom) <= pin.bytes;
}
export async function cacheDiscogsDump(pin: BulkPin, cache: string, options: {
  fetcher?: typeof fetch; availableBytes?: () => Promise<number>; minimumFreeBytes?: number; timeoutMs?: number;
  onVerificationProgress?: (value: { bytes: number; expected: number }) => void;
  onProgress?: (value: { bytes: number; expected: number; resumedFrom: number }) => void; signal?: AbortSignal;
} = {}) {
  const url = discogsDumpUrl(pin);
  requireValue(process.platform === 'linux', 'The metadata cache requires Linux kernel file locking.');
  requireValue(isAbsolute(cache), 'Use an absolute dedicated metadata cache.');
  const timeout = options.timeoutMs ?? DEADLINE;
  requireValue(Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= DEADLINE, 'Invalid metadata cache deadline.');
  const deadline = AbortSignal.timeout(timeout), transport = new AbortController();
  const signal = AbortSignal.any([deadline, transport.signal, ...(options.signal ? [options.signal] : [])]); signal.throwIfAborted();
  await mkdir(cache, { mode: 0o700, recursive: true });
  const entry = await lstat(cache); requireValue(entry.isDirectory() && !entry.isSymbolicLink(), 'Metadata cache must be a real directory.');
  cache = await realpath(cache);
  const directory = await open(cache, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let lease: KernelFileLock | undefined, data: FileHandle | undefined, response: Response | undefined;
  const target = join(cache, pin.sha256 + '.xml.gz'), partial = target + '.partial', state = partial + '.json', receiptPath = target + '.receipt.json';
  const guardPath = target + '.flock';
  const result = (receipt: Json, cacheHit: boolean, resumedFrom: number) => ({ path: target, version: 1, url, date: pin.date,
    bytes: pin.bytes, sha256: pin.sha256, licence: 'CC0-1.0' as const, completedAt: String(receipt.completedAt),
    cacheHit, resumedFrom, ...(receipt.reconciled === true ? { reconciled: true } : {}) });
  async function directoryMatches() {
    signal.throwIfAborted(); const descriptor = await directory.stat(), named = await lstat(cache);
    requireValue(descriptor.isDirectory() && !named.isSymbolicLink() && same(descriptor, named) && descriptor.uid === process.getuid!() && (descriptor.mode & 0o077) === 0,
      'Metadata cache must be an owned private real directory.');
    await lease?.assertHeld();
  }
  async function atomicJson(path: string, value: Json) {
    await directoryMatches(); const content = Buffer.from(JSON.stringify(value) + '\n'); requireValue(content.length <= 4096, 'Metadata receipt exceeds its bound.');
    if (await exists(path)) await boundedJson(path, signal);
    const temp = join(cache, '.metadata-' + randomUUID() + '.new'); let output: FileHandle | undefined;
    try {
      output = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      await pathMatches(output, temp); await output.writeFile(content); await output.sync(); await output.close(); output = undefined;
      await directoryMatches(); await rename(temp, path); await directory.sync();
    } finally { await output?.close(); await unlink(temp).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
  }
  async function available() {
    signal.throwIfAborted(); const value = options.availableBytes ? await options.availableBytes() : await statfs(cache).then(s => s.bavail * s.bsize);
    requireValue(Number.isSafeInteger(value) && value >= 0, 'Metadata cache capacity is unavailable.'); return value;
  }
  try {
    await directoryMatches();
    lease = await acquireKernelFileLock(guardPath, { signal }); await directoryMatches();
    // Never reinterpret/remove an old O_EXCL lock: an old-code transfer may own
    // it. Legacy stale locks require separately verified operator retirement.
    requireValue(!await exists(target + '.lock'), 'Legacy metadata transfer lock exists; preserve it until its owner is verified terminal.');
    let completed = await boundedJson(receiptPath, signal);
    if (completed) requireValue(receiptValid(completed, pin, url), 'Existing metadata receipt conflicts with its pin.');
    data = await optionalFile(target);
    if (data) {
      const info = await data.stat(); let links = 1;
      if (info.nlink === 2) {
        const pending = await exists(partial);
        requireValue(completed && pending?.isFile() && !pending.isSymbolicLink() && same(info, pending), 'Unexpected metadata cache hard links.'); links = 2;
      }
      requireValue(await hashFile(data, target, pin.bytes, signal, links, options.onVerificationProgress) === pin.sha256, 'Existing metadata cache conflicts with its pin.');
      await data.sync();
      if (!completed) {
        completed = { version: 1, url, date: pin.date, sha256: pin.sha256, bytes: pin.bytes, licence: 'CC0-1.0', licenceUrl: 'https://data.discogs.com/',
          completedAt: new Date().toISOString(), resumedFrom: pin.bytes, reconciled: true };
        await atomicJson(receiptPath, completed);
      }
      if (links === 2) { await directoryMatches(); await pathMatches(data, partial, pin.bytes, 2); await unlink(partial); await directory.sync(); await pathMatches(data, target, pin.bytes); }
      await directoryMatches(); await pathMatches(data, target, pin.bytes);
      return result(completed, true, pin.bytes);
    }
    const manifest = await boundedJson(state, signal);
    if (manifest) requireValue(matchesPin(manifest, pin, url, false), 'Partial metadata cache has conflicting provenance.');
    data = await optionalFile(partial, true); let offset = 0;
    if (data) {
      const info = await pathMatches(data, partial); requireValue(manifest && info.size <= pin.bytes, 'Partial metadata cache has conflicting provenance.');
      offset = info.size;
    }
    const minimum = options.minimumFreeBytes ?? MIN_FREE; requireValue(Number.isSafeInteger(minimum) && minimum >= 0, 'Invalid metadata cache reserve.');
    requireValue(await available() >= minimum + pin.bytes - offset + PROGRESS, 'Insufficient bounded metadata cache space.');
    let etag = typeof manifest?.etag === 'string' && /^[\x20-\x7e]{1,256}$/.test(manifest.etag) ? manifest.etag : undefined;
    if (offset < pin.bytes) {
      response = await (options.fetcher ?? fetch)(url, { redirect: 'error', credentials: 'omit', signal, headers: {
        'User-Agent': 'KaraBoothMetadata/1.0 (https://thepropervolume.com/contact/; hello@thepropervolume.com)', 'Accept-Encoding': 'identity',
        ...(offset ? { Range: 'bytes=' + offset + '-', ...(etag && !etag.startsWith('W/') ? { 'If-Range': etag } : {}) } : {}),
      } });
      const length = response.headers.get('content-length');
      requireValue(response.body && response.status === (offset ? 206 : 200) && (length === null || /^\d+$/.test(length) && Number(length) === pin.bytes - offset) &&
        [null, 'identity'].includes(response.headers.get('content-encoding')), 'Official metadata response does not match the expected byte range.');
      requireValue(!offset || response.headers.get('content-range') === 'bytes ' + offset + '-' + (pin.bytes - 1) + '/' + pin.bytes, 'Official metadata server did not honor the resume range.');
      etag = response.headers.get('etag') ?? etag;
      requireValue(etag === undefined || /^[\x20-\x7e]{1,256}$/.test(etag), 'Invalid metadata validator.');
      await atomicJson(state, { version: 1, url, date: pin.date, sha256: pin.sha256, expectedBytes: pin.bytes, etag,
        licence: 'CC0-1.0', licenceUrl: 'https://data.discogs.com/' });
      await directoryMatches();
      data ??= await open(partial, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      await pathMatches(data, partial, offset);
      let size = offset, checkpoint = offset;
      for await (const chunk of response.body!) {
        signal.throwIfAborted(); requireValue(size + chunk.byteLength <= pin.bytes, 'Official metadata response exceeded its pin.');
        let written = 0;
        while (written < chunk.byteLength) { signal.throwIfAborted(); const result = await data.write(chunk, written, chunk.byteLength - written, size + written);
          requireValue(result.bytesWritten > 0, 'Metadata cache write stopped.'); written += result.bytesWritten; }
        size += chunk.byteLength;
        if (size - checkpoint >= PROGRESS) {
          await directoryMatches(); await pathMatches(data, partial, size);
          requireValue(await available() >= minimum + PROGRESS, 'Metadata cache reserve reached; partial file retained.');
          options.onProgress?.({ bytes: size, expected: pin.bytes, resumedFrom: offset }); checkpoint = size;
        }
      }
      requireValue(size === pin.bytes, 'Metadata transfer ended before its complete pin.'); await data.sync();
    }
    requireValue(data, 'Complete metadata partial is unavailable.');
    requireValue(await hashFile(data, partial, pin.bytes, signal, 1, options.onVerificationProgress) === pin.sha256, 'Official metadata SHA-256 mismatch; no completed cache published.');
    await data.sync();
    const receipt: Json = completed ?? { version: 1, url, date: pin.date, sha256: pin.sha256, bytes: pin.bytes, licence: 'CC0-1.0',
      licenceUrl: 'https://data.discogs.com/', completedAt: new Date().toISOString(), resumedFrom: offset };
    if (!completed) await atomicJson(receiptPath, receipt);
    await directoryMatches(); await pathMatches(data, partial, pin.bytes); signal.throwIfAborted();
    // Non-overwriting link is the commit point. Crash recovery recognizes only
    // this exact verified two-name inode with its already durable receipt.
    await link(partial, target); await directory.sync(); await pathMatches(data, target, pin.bytes, 2);
    await unlink(partial); await directory.sync(); await pathMatches(data, target, pin.bytes);
    return result(receipt, false, Number(receipt.resumedFrom));
  } finally {
    transport.abort();
    if (response?.body && !response.body.locked) {
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([response.body.cancel().catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]); }
      finally { clearTimeout(timer); }
    }
    try { await data?.close(); } finally { try { await lease?.close(); } finally { await directory.close(); } }
  }
}
async function main() {
  const [date, sha256, bytes, cache] = process.argv.slice(2);
  if (process.argv.length !== 6 || !cache) throw new Error('Provide DATE SHA256 BYTES PRIVATE_CACHE_DIRECTORY.');
  const result = await cacheDiscogsDump({ date, sha256, bytes: Number(bytes) }, cache,
    { onProgress: value => console.error(JSON.stringify(value)) });
  console.log(JSON.stringify(result));
}
if (isOperatorEntrypoint(import.meta.url, 'bulk-cache'))
  main().catch(error => { console.error(error instanceof Error ? error.message : 'Metadata cache transfer failed.'); process.exitCode = 1; });
