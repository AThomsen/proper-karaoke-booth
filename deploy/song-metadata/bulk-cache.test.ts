import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, link, symlink, rename, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { cacheDiscogsDump, discogsDumpUrl } from './bulk-cache';
const data = Buffer.from('synthetic compressed metadata bytes');
const pin = { date: '2026-12-01', sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
const linux = { skip: process.platform !== 'linux' };
const space = { minimumFreeBytes: 0, availableBytes: async () => 10 ** 9 };
const state = () => ({ version: 1, url: discogsDumpUrl(pin), date: pin.date, sha256: pin.sha256, expectedBytes: pin.bytes, etag: 'fixture', licence: 'CC0-1.0' });
const receipt = () => ({ version: 1, url: discogsDumpUrl(pin), date: pin.date, sha256: pin.sha256, bytes: pin.bytes,
  licence: 'CC0-1.0', completedAt: '2026-12-29T00:00:00.000Z', resumedFrom: 0 });
const completedPath = (root: string) => join(root, pin.sha256 + '.xml.gz');
const completeResponse = () => new Response(data, { headers: { 'Content-Length': String(data.length), ETag: 'fixture' } });
test('fixed official metadata URL rejects malformed pins', () => {
  assert.match(discogsDumpUrl(pin), /^https:\/\/data\.discogs\.com\//);
  for (const value of [{ ...pin, date: '2026-12-02' }, { ...pin, sha256: '../bad' }, { ...pin, bytes: Infinity }])
    assert.throws(() => discogsDumpUrl(value));
});
test('verified cache is immutable and reused without another request', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-cache-')); let calls = 0;
  try {
    const options = { minimumFreeBytes: 0, availableBytes: async () => 10 ** 9,
      fetcher: (async () => { calls++; return new Response(data, { headers: { 'Content-Length': String(data.length), ETag: 'fixture' } }); }) as typeof fetch };
    const result = await cacheDiscogsDump(pin, p, options); assert.deepEqual(await readFile(result.path), data);
    assert.equal((await cacheDiscogsDump(pin, p, options)).cacheHit, true); assert.equal(calls, 1);
    assert.equal((await readFile(result.path + '.receipt.json', 'utf8')).includes('CC0-1.0'), true);
  } finally { await rm(p, { recursive: true, force: true }); }
});
test('wrong hash and low reserve never produce a completed cache', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-cache-'));
  try {
    await assert.rejects(cacheDiscogsDump(pin, p, { availableBytes: async () => 0 }));
    await assert.rejects(cacheDiscogsDump(pin, p, { minimumFreeBytes: 0, availableBytes: async () => 10 ** 9,
      fetcher: (async () => new Response(Buffer.alloc(data.length), { headers: { 'Content-Length': String(data.length) } })) as typeof fetch }));
    await assert.rejects(readFile(join(p, pin.sha256 + '.xml.gz')));
  } finally { await rm(p, { recursive: true, force: true }); }
});
test('resumes only an exact pinned range and verifies the complete digest', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-cache-')); const offset = 9;
  try {
    const path = join(p, pin.sha256 + '.xml.gz.partial');
    await writeFile(path, data.subarray(0, offset), { mode: 0o600 });
    await writeFile(path + '.json', JSON.stringify(state()), { mode: 0o600 });
    const result = await cacheDiscogsDump(pin, p, { minimumFreeBytes: 0, availableBytes: async () => 10 ** 9,
      fetcher: (async (_url, init) => {
        assert.equal((init?.headers as Record<string, string>).Range, 'bytes=' + offset + '-');
        return new Response(data.subarray(offset), { status: 206, headers: {
          'Content-Length': String(data.length - offset), 'Content-Range': `bytes ${offset}-${data.length - 1}/${data.length}`, ETag: 'fixture',
        } });
      }) as typeof fetch });
    assert.equal(result.resumedFrom, offset); assert.deepEqual(await readFile(result.path), data);
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('kernel exclusion covers cache-hit reads and survives a persistent lock file', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-kernel-lock-'));
  let entered!: () => void, complete!: (value: Response) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const first = cacheDiscogsDump(pin, p, { ...space, fetcher: (async () => { entered(); return new Promise<Response>(resolve => { complete = resolve; }); }) as typeof fetch });
    await started;
    await assert.rejects(cacheDiscogsDump(pin, p, { ...space, fetcher: (async () => { throw new Error('Must not reach network.'); }) as typeof fetch }), /busy/i);
    complete(completeResponse()); await first;
    assert.equal((await stat(completedPath(p) + '.flock')).isFile(), true);
    assert.equal((await cacheDiscogsDump(pin, p, space)).cacheHit, true);
  } finally { complete?.(completeResponse()); await rm(p, { recursive: true, force: true }); }
});

test('never retires or alters a legacy transfer lock, even if its PID looks stale', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-legacy-lock-'));
  try {
    const legacy = completedPath(p) + '.lock', value = JSON.stringify({ pid: 2147483647, date: pin.date });
    await writeFile(legacy, value, { mode: 0o600 });
    await assert.rejects(cacheDiscogsDump(pin, p, space), /Legacy metadata transfer lock/);
    assert.equal(await readFile(legacy, 'utf8'), value);
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('repairs only missing verified receipts and completes the exact two-link commit crash state', linux, async () => {
  for (const phase of ['missing-receipt', 'before-link', 'after-link']) {
    const p = await mkdtemp(join(tmpdir(), 'discogs-commit-recovery-'));
    try {
      const target = completedPath(p), partial = target + '.partial';
      if (phase === 'missing-receipt') await writeFile(target, data, { mode: 0o600 });
      else {
        await writeFile(partial, data, { mode: 0o600 }); await writeFile(partial + '.json', JSON.stringify(state()), { mode: 0o600 });
        await writeFile(target + '.receipt.json', JSON.stringify(receipt()), { mode: 0o600 });
        if (phase === 'after-link') await link(partial, target);
      }
      const result = await cacheDiscogsDump(pin, p, { ...space, fetcher: (async () => { throw new Error('Must not fetch complete bytes.'); }) as typeof fetch });
      assert.deepEqual(await readFile(target), data); assert.equal((await stat(target)).nlink, 1);
      assert.equal(JSON.parse(await readFile(target + '.receipt.json', 'utf8')).sha256, pin.sha256);
      assert.equal(result.cacheHit, phase !== 'before-link');
      if (phase !== 'missing-receipt') await assert.rejects(stat(partial));
    } finally { await rm(p, { recursive: true, force: true }); }
  }
});

test('refuses conflicting receipts, symlinks, aliases and oversized state without modifying unrelated bytes', linux, async () => {
  const root = await mkdtemp(join(tmpdir(), 'discogs-unsafe-paths-'));
  try {
    const victim = join(root, 'victim'); await writeFile(victim, 'synthetic unrelated bytes', { mode: 0o600 });
    for (const kind of ['state-symlink', 'state-large', 'partial-hardlink', 'target-hardlink', 'guard-symlink', 'receipt-conflict']) {
      const p = join(root, kind); await mkdir(p, { mode: 0o700 }); const target = completedPath(p), partial = target + '.partial';
      if (kind === 'state-symlink') await symlink(victim, partial + '.json');
      if (kind === 'state-large') await writeFile(partial + '.json', ' '.repeat(4097), { mode: 0o600 });
      if (kind === 'partial-hardlink') { await link(victim, partial); await writeFile(partial + '.json', JSON.stringify(state()), { mode: 0o600 }); }
      if (kind === 'target-hardlink') await link(victim, target);
      if (kind === 'guard-symlink') await symlink(victim, target + '.flock');
      if (kind === 'receipt-conflict') { await writeFile(target, data, { mode: 0o600 }); await writeFile(target + '.receipt.json', JSON.stringify({ ...receipt(), date: '2026-11-01' }), { mode: 0o600 }); }
      await assert.rejects(cacheDiscogsDump(pin, p, space));
      assert.equal(await readFile(victim, 'utf8'), 'synthetic unrelated bytes');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a partial swapped while fetching is detected before any append to either inode', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-inode-race-')), offset = 9;
  try {
    const target = completedPath(p), partial = target + '.partial', original = join(p, 'original');
    await writeFile(partial, data.subarray(0, offset), { mode: 0o600 }); await writeFile(partial + '.json', JSON.stringify(state()), { mode: 0o600 });
    const replacement = Buffer.alloc(offset, 42); let cancelled = false;
    await assert.rejects(cacheDiscogsDump(pin, p, { ...space, fetcher: (async () => {
      await rename(partial, original); await writeFile(partial, replacement, { mode: 0o600 });
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206, headers: { 'Content-Range': 'bytes ' + offset + '-' + (pin.bytes - 1) + '/' + pin.bytes } });
    }) as typeof fetch }), /identity changed/);
    assert.equal(cancelled, true); assert.deepEqual(await readFile(original), data.subarray(0, offset)); assert.deepEqual(await readFile(partial), replacement);
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('rejected response bodies are cancelled and their owned signal is aborted', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-rejected-body-')); let cancelled = false, observed: AbortSignal | undefined;
  try {
    await assert.rejects(cacheDiscogsDump(pin, p, { ...space, fetcher: (async (_url, init) => {
      observed = init?.signal ?? undefined;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206 });
    }) as typeof fetch }), /expected byte range/);
    assert.equal(cancelled, true); assert.equal(observed?.aborted, true);
  } finally { await rm(p, { recursive: true, force: true }); }
});

test('caller signal cannot remove the fixed deadline and cancellation covers local cache hashing', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-cancellation-')), caller = new AbortController();
  const keepAlive = setInterval(() => {}, 100);
  try {
    await assert.rejects(cacheDiscogsDump(pin, p, { ...space, timeoutMs: 75, signal: caller.signal,
      fetcher: (async (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))) as typeof fetch }));
    assert.equal(caller.signal.aborted, false);
    const bytes = Buffer.alloc(4 * 1024 * 1024, 7), large = { ...pin, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const target = join(p, large.sha256 + '.xml.gz'); await writeFile(target, bytes, { mode: 0o600 });
    const stop = new AbortController(); let checked = 0;
    await assert.rejects(cacheDiscogsDump(large, p, { ...space, signal: stop.signal,
      onVerificationProgress: () => { checked++; stop.abort(); } }), /abort/i);
    assert.equal(checked, 1); await assert.rejects(stat(target + '.receipt.json')); assert.equal((await stat(target)).size, bytes.length);
  } finally { clearInterval(keepAlive); await rm(p, { recursive: true, force: true }); }
});

test('actual killed writer releases its kernel lock and a new process resumes only its verified partial', linux, async () => {
  const p = await mkdtemp(join(tmpdir(), 'discogs-process-crash-')), offset = 9;
  const module = pathToFileURL(resolve('deploy/song-metadata/bulk-cache.ts')).href;
  const code = `import {cacheDiscogsDump} from ${JSON.stringify(module)};import{stat}from'node:fs/promises';
    const pin=${JSON.stringify(pin)},cache=${JSON.stringify(p)},bytes=Buffer.from(${JSON.stringify(data.toString('base64'))},'base64');
    const partial=cache+'/'+pin.sha256+'.xml.gz.partial';
    setInterval(async()=>{try{if((await stat(partial)).size===${offset}){process.stdout.write('READY\\n');}}catch{}},10);
    await cacheDiscogsDump(pin,cache,{minimumFreeBytes:0,availableBytes:async()=>1e9,fetcher:async()=>new Response(new ReadableStream({start(c){c.enqueue(bytes.subarray(0,${offset}));}}),{headers:{'Content-Length':String(bytes.length)}})});`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Synthetic crash fixture did not become ready.')), 6000); let output = '';
      child.stdout.on('data', data => { output += data; if (output.includes('READY')) { clearTimeout(timer); resolve(); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Synthetic crash fixture exited early.')); });
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill('SIGKILL'); await exited;
    const result = await cacheDiscogsDump(pin, p, { ...space, fetcher: (async (_url, init) => {
      assert.equal((init?.headers as Record<string, string>).Range, 'bytes=' + offset + '-');
      return new Response(data.subarray(offset), { status: 206, headers: { 'Content-Range': 'bytes ' + offset + '-' + (pin.bytes - 1) + '/' + pin.bytes } });
    }) as typeof fetch });
    assert.equal(result.resumedFrom, offset); assert.deepEqual(await readFile(result.path), data);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await rm(p, { recursive: true, force: true }); }
});
