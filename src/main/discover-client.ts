import type { CatalogRequestTrack } from '../domain/catalog-request';
import { Worker, MessageChannel } from 'node:worker_threads';
import { join } from 'node:path';
import type { DiscoverPage, DiscoverQuery, DiscoverResult } from '../domain/discover';
import { discoverFileLimit } from './discover-cache';
import type { DiscoverScope } from './discover-index';

/** The worker can request only these public, content-addressed catalog objects.
 * No query, local recording, credential or account identifier leaves the host. */
export async function fetchDiscover(file: string, signal: AbortSignal, fetcher = fetch) {
  const max = discoverFileLimit(file);
  const response = await fetcher('https://apps.thepropervolume.com/v1/catalog/' + file, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length') ?? 0) > max) {
    await response.body?.cancel();
    throw new Error('Discover is unavailable.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > max) { await reader.cancel(); throw new Error('Invalid metadata size.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}
type WorkerResult = DiscoverResult | { status: 'scanned'; source: DiscoverPage['source'] };

export class DiscoverClient {
  private worker?: Worker;
  private requests = new Map<number, (result: WorkerResult) => void>();
  private next = 0;
  private controller = new AbortController();
  private refreshAt = 0;
  constructor(private readonly directory: string, private readonly enabled: () => boolean) {}
  private getWorker() {
    if (this.worker) return this.worker;
    const worker = new Worker(join(__dirname, 'discover-worker.cjs'), {
      env: {}, workerData: { file: join(this.directory, 'discover-cache.sqlite') },
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    });
    this.worker = worker;
    worker.unref();
    worker.on('message', async ({ read, id, result }) => {
      if (this.worker !== worker) return;
      if (typeof read === 'string') {
        const bytes = this.enabled() ? await fetchDiscover(read, this.controller.signal).catch(() => undefined) : undefined;
        if (this.worker === worker) worker.postMessage({ id, bytes });
        return;
      }
      this.requests.get(id)?.(result);
      this.requests.delete(id);
    });
    const failed = () => { if (this.worker === worker) this.close(); };
    worker.on('error', failed);
    worker.on('exit', failed);
    return worker;
  }
  async recordings(ids: string[]): Promise<CatalogRequestTrack[]> {
    if (!ids.length || ids.length > 15000 || !this.worker || !this.enabled()) return [];
    const { port1, port2 } = new MessageChannel();
    try {
      return await new Promise<CatalogRequestTrack[]>(resolve => {
        const timer = setTimeout(() => resolve([]), 1500);
        const done = (tracks: CatalogRequestTrack[]) => { clearTimeout(timer); resolve(tracks); };
        port1.once('message', done);
        port1.once('close', () => done([]));
        try { this.worker!.postMessage({ lookup: { ids, reply: port2 } }, [port2]); }
        catch { port2.close(); done([]); }
      });
    } finally { port1.close(); }
  }

  async request(scope: DiscoverScope, query: DiscoverQuery): Promise<DiscoverResult> {
    const result = await this.run(scope, query, query.refresh);
    return result.status === 'scanned' ? { status: 'unavailable' } : result;
  }

  /** Rematch the full library without collecting history or building a page of search results. */
  async scan(scope: DiscoverScope, refresh = false): Promise<DiscoverPage['source'] | 'unavailable'> {
    const result = await this.run(scope, undefined, refresh);
    return result.status === 'scanned' ? result.source : 'unavailable';
  }

  private async run(scope: DiscoverScope, query?: DiscoverQuery, refresh = false): Promise<WorkerResult> {
    if (this.requests.size >= 4) return { status: 'unavailable' };
    const id = ++this.next;
    if (refresh && scope.catalogAllowed) {
      const now = Date.now();
      if (now < this.refreshAt) refresh = false;
      else this.refreshAt = now + 15000;
    }
    try {
      const worker = this.getWorker();
      return await new Promise<WorkerResult>((resolve, reject) => {
        const timer = setTimeout(() => this.close(), 120000);
        timer.unref();
        this.requests.set(id, value => { clearTimeout(timer); resolve(value); });
        try { worker.postMessage({ id, scope, query, refresh }); }
        catch (error) { clearTimeout(timer); this.requests.delete(id); reject(error); }
      });
    } catch { return { status: 'unavailable' }; }
  }
  close() {
    this.controller.abort();
    this.controller = new AbortController();
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
    for (const resolve of this.requests.values()) resolve({ status: 'unavailable' });
    this.requests.clear();
  }
}
