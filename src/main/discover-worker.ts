import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { DiscoverQuery } from '../domain/discover';
import { DiscoverCache } from './discover-cache';
import { DiscoverIndex, type DiscoverScope } from './discover-index';

const port = parentPort!;
let next = 0;
const pending = new Map<number, (bytes?: Uint8Array) => void>();
function read(file: string): Promise<Uint8Array> {
  const id = ++next;
  return new Promise((resolve, reject) => {
    pending.set(id, bytes => bytes ? resolve(bytes) : reject(new Error('Edition unavailable.')));
    port.postMessage({ read: file, id });
  });
}
function openCache() {
  try { return new DiscoverCache(workerData.file, read); }
  catch { return new DiscoverCache(':memory:', read); }
}
const cache = openCache();
let index: DiscoverIndex | undefined;
let tail = Promise.resolve();
port.on('message', (message: { id: number; scope?: DiscoverScope; query?: DiscoverQuery; refresh?: boolean; bytes?: Uint8Array; lookup?: {ids: string[]; reply: MessagePort} }) => {
  if (message.lookup) {
    const { ids, reply } = message.lookup;
    // Only use a complete edition. A pending download must not delay sign-in.
    try { reply.postMessage(index?.recordings(ids) ?? []); }
    finally { reply.close(); }
    return;
  }
  const { scope, id, query } = message;
  if (!scope) {
    pending.get(id)?.(message.bytes);
    pending.delete(id);
    return;
  }
  tail = tail.then(async () => {
    try {
      const data = await cache.sync(message.refresh, scope.catalogAllowed);
      if (!index || index.data !== data) index = new DiscoverIndex(data);
      if (query) {
        port.postMessage({ id, result: index.browse(scope, query) });
      } else {
        index.scan(scope.library);
        const source = scope.catalogAllowed ? data.source : 'offline';
        port.postMessage({ id, result: { status: 'scanned', source } });
      }
    } catch { port.postMessage({ id, result: { status: 'unavailable' } }); }
  });
});
