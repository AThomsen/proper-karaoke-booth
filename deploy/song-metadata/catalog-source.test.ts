import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm, symlink, link, chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCurrentCatalog, readCatalogReaderToken } from './catalog-source';

const token = 'synthetic_catalog_reader_credential_1234567890';
const row = (id: string) => ({ youtubeId: id, title: 'Fictional song', artist: 'Fictional artist', brandCode: 'TEST', ignored: 'not exported' });
const status = { revision: '37', searchableCount: 2, recordCount: 2 };
const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
function fixture(values: unknown[]) {
  let count = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:8765\/v1\/catalog\//);
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer ' + token);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    return response(values[count++]);
  }) as typeof fetch;
  return { fetcher, pause: async () => {}, calls: () => count };
}
test('exports one complete public revision with no private/raw fields', async () => {
  const f = fixture([status, { items: [row('AAAAAAAAAAA'), row('BBBBBBBBBBB')], metadata: { revision: '37' }, nextCursor: null }, status]);
  const result = await readCurrentCatalog(token, f);
  assert.equal(result.catalogRevision, '37'); assert.equal(result.records.length, 2); assert.equal(f.calls(), 3);
  assert.equal('ignored' in result.records[0], false); assert.match(result.sourceDataSha256, /^[0-9a-f]{64}$/);
});
test('rejects revision drift, duplicates, incomplete and empty projections', async () => {
  for (const values of [
    [status, { items: [row('AAAAAAAAAAA'), row('AAAAAAAAAAA')], metadata: { revision: '37' }, nextCursor: null }],
    [status, { items: [row('AAAAAAAAAAA')], metadata: { revision: '38' }, nextCursor: null }],
    [status, { items: [row('AAAAAAAAAAA')], metadata: { revision: '37' }, nextCursor: null }, status],
    [{ ...status, searchableCount: 0 }],
  ]) await assert.rejects(readCurrentCatalog(token, fixture(values)));
});
test('rejects repeated cursor and preserves exact case-sensitive video identity', async () => {
  const p = { items: [row('AAAAAAAAAAA')], metadata: { revision: '37' }, nextCursor: 'same' };
  await assert.rejects(readCurrentCatalog(token, fixture([status, p, { ...p, items: [row('BBBBBBBBBBB')] }])));
  const f = fixture([status, { items: [row('AAAAAAAAAAA'), row('aaaaaaaaaaa')], metadata: { revision: '37' }, nextCursor: null }, status]);
  assert.equal((await readCurrentCatalog(token, f)).records.length, 2);
});
test('invalid credentials never issue a request', async () => {
  let called = false;
  await assert.rejects(readCurrentCatalog('bad\ncredential', { fetcher: (async () => { called = true; return response({}); }) as typeof fetch }));
  assert.equal(called, false);
});

test('private token helper uses a bounded private regular descriptor and returns no metadata', async () => {
  const p = await mkdtemp(join(tmpdir(), 'tpv-catalog-token-'));
  try {
    const path = join(p, 'reader'); await writeFile(path, token + '\n', { mode: 0o600 });
    assert.equal(await readCatalogReaderToken(path), token);
    await assert.rejects(readCatalogReaderToken('relative-reader'), error => {
      assert.equal((error as Error).message.includes(token), false); return /unavailable or unsafe/.test((error as Error).message);
    });
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('private token helper rejects aliases, links, public modes and bounded invalid data', async () => {
  const p = await mkdtemp(join(tmpdir(), 'tpv-catalog-token-denial-'));
  try {
    const original = join(p, 'original'); await writeFile(original, token, { mode: 0o600 });
    const alias = join(p, 'alias'); await symlink(original, alias); await assert.rejects(readCatalogReaderToken(alias));
    const hard = join(p, 'hard'); await link(original, hard); await assert.rejects(readCatalogReaderToken(hard));
    for (const [name, value] of [['large', Buffer.alloc(513, 65)], ['encoding', Buffer.from([255])], ['newline', Buffer.from(token + '\nsecret')], ['empty', Buffer.alloc(0)]] as const) {
      const path = join(p, name); await writeFile(path, value, { mode: 0o600 }); await assert.rejects(readCatalogReaderToken(path), /unavailable or unsafe/);
    }
    const directory = join(p, 'directory'); await mkdir(directory, { mode: 0o700 }); await assert.rejects(readCatalogReaderToken(directory));
    if (process.platform !== 'win32') {
      const publicFile = join(p, 'public'); await writeFile(publicFile, token, { mode: 0o600 }); await chmod(publicFile, 0o644);
      await assert.rejects(readCatalogReaderToken(publicFile));
    }
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('reader rejects oversized, malformed UTF-8 and unavailable responses before exporting', async () => {
  for (const res of [new Response('x'.repeat(1024 * 1024 + 1)), new Response(Buffer.from([255])), new Response('{}', { status: 503 })]) {
    await assert.rejects(readCurrentCatalog(token, { fetcher: (async () => res) as typeof fetch }));
  }
});

test('rejected catalog response bodies and their owned requests are cancelled promptly', async () => {
  let cancelled = false, signal: AbortSignal | undefined;
  await assert.rejects(readCurrentCatalog(token, { fetcher: (async (_url, init) => {
    signal = init?.signal ?? undefined;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503 });
  }) as typeof fetch }), /unavailable/);
  assert.equal(cancelled, true); assert.equal(signal?.aborted, true);
});
