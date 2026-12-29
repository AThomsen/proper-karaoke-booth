import { isOperatorEntrypoint } from './operator-entrypoint';
/** Fixed local catalog-reader export; does not consume the anonymous bucket. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, link, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isCatalogRequestTrack } from '../../src/domain/catalog-request';
import type { CatalogVersion } from './discover-projection';

const BASE = 'http://127.0.0.1:8765/v1/catalog/';
const TOKEN = /^[A-Za-z0-9._~-]{32,256}$/;
const REVISION = /^[1-9][0-9]{0,18}$/;
const MAX_RECORDS = 250000;
export type CurrentCatalog = { version: 1; catalogRevision: string; observedAt: string;
  source: 'karaoke-nerds-public-projection'; sourceDataSha256: string; records: CatalogVersion[] };

/** Fixed-descriptor bounded read, also used by the private scheduled worker. */
export async function readCatalogReaderToken(tokenFile: string): Promise<string> {
  let file: FileHandle | undefined;
  try {
    if (!isAbsolute(tokenFile)) throw new Error();
    file = await open(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 512 ||
        process.platform !== 'win32' && ((before.mode & 0o077) !== 0 || before.uid !== process.getuid!())) throw new Error();
    const bytes = Buffer.alloc(513); let size = 0;
    while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
    const after = await file.stat(), named = await lstat(tokenFile);
    if (size > 512 || size !== before.size || named.isSymbolicLink() || named.dev !== before.dev || named.ino !== before.ino ||
        after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1 || named.nlink !== 1 || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error();
    const token = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)).trim();
    if (!TOKEN.test(token)) throw new Error();
    return token;
  } catch { throw new Error('The private catalog reader credential file is unavailable or unsafe.'); }
  finally { await file?.close(); }
}

async function writeCatalogExclusive(output: string, result: CurrentCatalog) {
  const target = resolve(output), parent = dirname(target), temp = join(parent, '.catalog-' + randomUUID() + '.new');
  let file: FileHandle | undefined;
  try {
    file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await file.writeFile(JSON.stringify(result) + '\n'); await file.sync(); await file.close(); file = undefined;
    await link(temp, target);
    const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); await unlink(temp); await directory.sync(); } finally { await directory.close(); }
  } finally { await file?.close(); await unlink(temp).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.status !== 200 || !response.body) throw new Error('The fixed catalog reader is unavailable.');
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw new Error('The catalog reader response exceeds its bound.');
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog-reader JSON.');
  return value as Record<string, unknown>;
}

export async function readCurrentCatalog(token: string, options: { fetcher?: typeof fetch; pause?: () => Promise<unknown>;
  onProgress?: (counts: { pages: number; recordings: number; expected: number }) => void } = {}): Promise<CurrentCatalog> {
  if (!TOKEN.test(token)) throw new Error('Invalid private catalog reader credential.');
  const request = async (path: string) => {
    const controller = new AbortController(); let response: Response | undefined;
    try {
      response = await (options.fetcher ?? fetch)(BASE + path, {
        redirect: 'error', credentials: 'omit', signal: AbortSignal.any([AbortSignal.timeout(15000), controller.signal]),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': 'KaraBoothDiscoverOperator/1.0' },
      });
      return await jsonResponse(response);
    } finally {
      controller.abort();
      if (response?.body && !response.body.locked) {
        let timer: NodeJS.Timeout | undefined;
        try { await Promise.race([response.body.cancel().catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]); }
        finally { clearTimeout(timer); }
      }
    }
  };
  const first = await request('status');
  if (typeof first.revision !== 'string' || !REVISION.test(first.revision) || !Number.isSafeInteger(first.searchableCount) ||
      Number(first.searchableCount) < 1 || Number(first.searchableCount) > MAX_RECORDS)
    throw new Error('The public catalog projection is empty or exceeds its bound.');
  const records: CatalogVersion[] = [], videos = new Set<string>(), cursors = new Set<string>();
  let cursor: string | null = null, pages = 0;
  do {
    if (pages) await (options.pause ?? (() => wait(25)))();
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    const page = await request('tracks?' + params);
    if (!Array.isArray(page.items) || page.items.length > 100 || !page.metadata || typeof page.metadata !== 'object' ||
        (page.metadata as Record<string, unknown>).revision !== first.revision ||
        !(page.nextCursor === null || typeof page.nextCursor === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(page.nextCursor)))
      throw new Error('Catalog revision changed or a page is invalid.');
    for (const value of page.items) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid catalog recording.');
      const row = value as Record<string, unknown>;
      const track = { youtubeId: row.youtubeId, title: row.title, artist: row.artist,
        ...(typeof row.brandCode === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/.test(row.brandCode) ? { brandCode: row.brandCode } : {}) };
      if (!isCatalogRequestTrack(track) || videos.has(track.youtubeId) || records.length >= MAX_RECORDS)
        throw new Error('Invalid, duplicate or excessive catalog recording.');
      videos.add(track.youtubeId); records.push(track);
    }
    cursor = page.nextCursor as string | null;
    if (cursor && (cursors.has(cursor) || page.items.length === 0)) throw new Error('Repeated catalog cursor.');
    if (cursor) cursors.add(cursor);
    pages++; options.onProgress?.({ pages, recordings: records.length, expected: Number(first.searchableCount) });
    if (pages > 2500) throw new Error('Catalog paging exceeds its bound.');
  } while (cursor);
  const last = await request('status');
  if (last.revision !== first.revision || last.searchableCount !== first.searchableCount || records.length !== first.searchableCount)
    throw new Error('The complete catalog did not reconcile to one revision.');
  records.sort((a, b) => a.youtubeId < b.youtubeId ? -1 : a.youtubeId > b.youtubeId ? 1 : 0);
  return { version: 1, catalogRevision: first.revision, observedAt: new Date().toISOString(),
    source: 'karaoke-nerds-public-projection',
    sourceDataSha256: createHash('sha256').update(JSON.stringify({ catalogRevision: first.revision, records })).digest('hex'), records };
}

async function main() {
  const [tokenFile, output] = process.argv.slice(2);
  if (process.argv.length !== 4 || !tokenFile || !isAbsolute(tokenFile) || !output)
    throw new Error('Provide the fixed reader credential file and a NEW output filename.');
  const result = await readCurrentCatalog(await readCatalogReaderToken(tokenFile), {
    onProgress: counts => { if (counts.pages % 100 === 0) console.error(JSON.stringify(counts)); },
  });
  await writeCatalogExclusive(output, result);
  console.log(JSON.stringify({ catalogRevision: result.catalogRevision, recordings: result.records.length,
    sourceDataSha256: result.sourceDataSha256 }));
}
if (isOperatorEntrypoint(import.meta.url, 'catalog-source'))
  main().catch(() => { console.error('Catalog export failed; no publication was changed. Inspect only protected operator configuration.'); process.exitCode = 1; });
