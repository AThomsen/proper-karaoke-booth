import assert from 'node:assert/strict';
import { chmod, chown, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import test from 'node:test';
import { createRefreshBudget, REFRESH_FREE_FLOOR, REFRESH_WORKSPACE_MARGIN, RefreshBudgetError } from './refresh-budget';

const linux = { skip: process.platform !== 'linux' };
const MiB = 1024 ** 2, GiB = 1024 ** 3, enough = REFRESH_FREE_FLOOR + REFRESH_WORKSPACE_MARGIN + GiB;
const availableBytes = async () => enough;
const errorCode = (code: RefreshBudgetError['code']) => (error: unknown) => error instanceof RefreshBudgetError && error.code === code;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'tpv-refresh-budget-')), state = join(root, 'state'), publicRoot = join(root, 'public');
  await mkdir(state, { mode: 0o700 }); await mkdir(publicRoot, { mode: 0o755 });
  return { root, state, publicRoot, options: { stateDirectory: state, publicDirectory: publicRoot, availableBytes } };
}
async function directory(parent: string, name: string) { const path = join(parent, name); await mkdir(path, { recursive: true, mode: 0o700 }); return path; }
async function file(path: string, contents = 'fixture', mode = 0o600) { await writeFile(path, contents, { mode }); }
async function sparse(path: string, bytes: number) { const descriptor = await open(path, 'wx', 0o600); try { await descriptor.truncate(bytes); } finally { await descriptor.close(); } }

test('initial full metadata scan separately counts apparent/allocated usage without reading contents', linux, async () => {
  const f = await fixture(); let held = 0;
  try {
    const cache = await directory(f.state, 'wikidata-cache'), work = await directory(f.state, 'work'), summaries = await directory(f.state, 'receipts');
    await file(join(cache, 'response.json')); await file(join(work, 'part.json'), 'synthetic readonly stage', 0o444); await file(join(summaries, 'run.json'));
    await file(join(f.publicRoot, 'discover-manifest-v1.json'), '{}', 0o444);
    await file(join(f.publicRoot, 'discover-' + 'a'.repeat(64) + '.json'), '{}', 0o444);
    await file(join(f.publicRoot, '.discover-publish.flock'), '');
    const budget = createRefreshBudget({ ...f.options, assertHeld: async () => { held++; } });
    const first = await budget.check(); assert.equal(first.fullScan, true); assert.equal(first.usage.cache.files, 1);
    assert.equal(first.usage.work.files, 1); assert.equal(first.usage.receipts.files, 1); assert.equal(first.usage.public.files, 3);
    for (const usage of Object.values(first.usage)) assert.equal(usage.chargedBytes, Math.max(usage.apparentBytes, usage.allocatedBytes));
    assert.ok(first.filesystems.some(fs => fs.roles.includes('root-filesystem'))); assert.equal(held, 2);
    first.usage.cache.files = -99;
    const next = await budget.check(); assert.equal(next.fullScan, false); assert.equal(next.usage.cache.files, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('free floor plus fixed workspace margin is checked before invoking any provider operation', linux, async () => {
  const f = await fixture(); let called = false;
  try {
    const budget = createRefreshBudget({ ...f.options, availableBytes: async () => REFRESH_FREE_FLOOR + REFRESH_WORKSPACE_MARGIN - 1 });
    await assert.rejects(budget.query(async () => { called = true; }), errorCode('SPACE')); assert.equal(called, false);
    assert.equal(await createRefreshBudget({ ...f.options, availableBytes: async () => REFRESH_FREE_FLOOR + REFRESH_WORKSPACE_MARGIN }).query(async () => 42), 42);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('apparent sparse-file size enforces independent cache/work and combined workspace limits', linux, async () => {
  for (const scenario of ['work', 'cache', 'combined']) {
    const f = await fixture();
    try {
      const work = await directory(f.state, 'work'), wd = await directory(f.state, 'wikidata-cache'), ab = await directory(f.state, 'acousticbrainz-cache');
      if (scenario === 'work') await sparse(join(work, 'large'), 256 * MiB + 1);
      if (scenario === 'cache') { await sparse(join(wd, 'one'), 129 * MiB); await sparse(join(ab, 'two'), 129 * MiB); }
      if (scenario === 'combined') { await sparse(join(wd, 'one'), 6 * MiB); await sparse(join(work, 'two'), 6 * MiB); }
      await assert.rejects(createRefreshBudget({ ...f.options, ...(scenario === 'combined' ? { limits: { privateBytes: 10 * MiB } } : {}) }).check(), errorCode('LIMIT'));
      assert.equal((await lstat(work)).isDirectory(), true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('cache/work file counts and summary/promotion receipt budgets combine across designated roots', linux, async () => {
  const f = await fixture();
  try {
    const wd = await directory(f.state, 'wikidata-cache'), ab = await directory(f.state, 'acousticbrainz-cache'), work = await directory(f.state, 'work');
    await file(join(wd, 'one')); await file(join(ab, 'two')); await file(join(work, 'three'));
    await assert.rejects(createRefreshBudget({ ...f.options, limits: { privateFiles: 2 } }).check(), errorCode('LIMIT'));
    const summaries = await directory(f.state, 'receipts'), promotions = await directory(f.state, 'promotion-receipts');
    await sparse(join(summaries, 'one'), 129 * MiB); await sparse(join(promotions, 'two'), 129 * MiB);
    await assert.rejects(createRefreshBudget(f.options).check(), errorCode('LIMIT'));
    await assert.rejects(createRefreshBudget({ ...f.options, limits: { receiptFiles: 1 } }).check(), errorCode('LIMIT'));
    assert.equal((await lstat(join(wd, 'one'))).isFile(), true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('public immutable history is bounded without deletion and only known flat artifacts are admitted', linux, async () => {
  for (const scenario of ['temporary', 'unexpected', 'directory', 'lock', 'bytes', 'count']) {
    const f = await fixture();
    try {
      const name = scenario === 'temporary' ? '.discover-part-pending.tmp' : scenario === 'unexpected' ? 'notes.txt' :
        scenario === 'lock' ? '.discover-publish.flock' : 'discover-' + 'b'.repeat(64) + '.json';
      if (scenario === 'directory') await directory(f.publicRoot, 'archive');
      else if (scenario === 'bytes') await sparse(join(f.publicRoot, name), 2 * GiB + 1);
      else await file(join(f.publicRoot, name));
      if (scenario === 'count') await file(join(f.publicRoot, 'discover-v1.json'));
      await assert.rejects(createRefreshBudget({ ...f.options, ...(scenario === 'count' ? { limits: { publicFiles: 1 } } : {}) }).check(),
        errorCode(['bytes', 'count'].includes(scenario) ? 'LIMIT' : 'UNSAFE'));
      assert.equal((await lstat(f.publicRoot)).isDirectory(), true);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('symlink, hardlink and unsafe custody hold without following or changing unrelated files', linux, async () => {
  for (const kind of ['symlink', 'hardlink', 'directory-mode', 'file-mode']) {
    const f = await fixture();
    try {
      const cache = await directory(f.state, 'wikidata-cache'), outside = join(f.root, 'outside'); await file(outside, 'unrelated fixture');
      if (kind === 'symlink') await symlink(outside, join(cache, 'entry'));
      if (kind === 'hardlink') await link(outside, join(cache, 'entry'));
      if (kind === 'directory-mode') await chmod(cache, 0o770);
      if (kind === 'file-mode') { await file(join(cache, 'entry')); await chmod(join(cache, 'entry'), 0o666); }
      await assert.rejects(createRefreshBudget(f.options).check(), errorCode('UNSAFE'));
      assert.equal(await readFile(outside, 'utf8'), 'unrelated fixture');
    } finally { await rm(f.root, { recursive: true, force: true }); }
  }
});

test('observed root replacement is rejected on cheap checks and during a capacity callback', linux, async () => {
  const f = await fixture();
  try {
    const work = await directory(f.state, 'work'), budget = createRefreshBudget(f.options); await budget.check();
    await rename(work, join(f.state, 'retained-work')); await directory(f.state, 'work');
    await assert.rejects(budget.check(), errorCode('DRIFT'));
    let changed = false;
    const second = createRefreshBudget({ ...f.options, availableBytes: async () => {
      if (!changed) { changed = true; await rename(work, join(f.state, 'retained-work-two')); await directory(f.state, 'work'); } return enough;
    } });
    await assert.rejects(second.check(), errorCode('DRIFT'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('periodic full scans measure new cache files while every intervening check still checks statfs', linux, async () => {
  const f = await fixture(); let capacityCalls = 0;
  try {
    const cache = await directory(f.state, 'wikidata-cache');
    const budget = createRefreshBudget({ ...f.options, limits: { rescanEveryChecks: 2 }, availableBytes: async () => { capacityCalls++; return enough; } });
    assert.equal((await budget.check()).fullScan, true); await file(join(cache, 'new'));
    const cheap = await budget.check(); assert.equal(cheap.fullScan, false); assert.equal(cheap.usage.cache.files, 0);
    const measured = await budget.check(); assert.equal(measured.fullScan, true); assert.equal(measured.usage.cache.files, 1); assert.ok(capacityCalls >= 3);
    assert.equal((await budget.check({ fullScan: true })).fullScan, true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('missing optional directories can be safely created but required/alias roots and excessive traversal fail closed', linux, async () => {
  const f = await fixture();
  try {
    const budget = createRefreshBudget(f.options); await budget.check(); const work = await directory(f.state, 'work');
    await file(join(work, 'new')); assert.equal((await budget.check({ fullScan: true })).usage.work.files, 1);
    await directory(work, 'one/two'); await assert.rejects(createRefreshBudget({ ...f.options, limits: { depth: 1 } }).check(), errorCode('LIMIT'));
    const alias = join(f.root, 'alias'); await symlink(f.state, alias);
    await assert.rejects(createRefreshBudget({ ...f.options, stateDirectory: alias }).check(), errorCode('UNSAFE'));
    assert.throws(() => createRefreshBudget({ ...f.options, publicDirectory: join(f.state, 'public') }), errorCode('UNSAFE'));
    assert.throws(() => createRefreshBudget({ ...f.options, limits: { cacheBytes: 257 * MiB } }), errorCode('UNSAFE'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('both actual filesystem devices are checked independently, including a small tmpfs public root', linux, async t => {
  const f = await fixture(); let publicRoot: string | undefined;
  try {
    try { publicRoot = await mkdtemp('/dev/shm/tpv-refresh-budget-'); } catch { t.skip('No isolated second filesystem available.'); return; }
    const one = await lstat(f.state), two = await lstat(publicRoot);
    if (one.dev === two.dev) { t.skip('Fixture roots share one filesystem.'); return; }
    const devices = new Set<string>();
    const budget = createRefreshBudget({ stateDirectory: f.state, publicDirectory: publicRoot, availableBytes: async (_path, device) => {
      devices.add(device); return device === String(two.dev) ? REFRESH_FREE_FLOOR : enough;
    } });
    await assert.rejects(budget.check(), errorCode('SPACE')); assert.ok(devices.has(String(one.dev))); assert.ok(devices.has(String(two.dev)));
  } finally { if (publicRoot) await rm(publicRoot, { recursive: true, force: true }); await rm(f.root, { recursive: true, force: true }); }
});

test('a changed filesystem probe is rejected before capacity can be attributed to its old device', linux, async t => {
  const f = await fixture(); let publicRoot: string | undefined, retained: string | undefined, queriedChangedProbe = false;
  try {
    try { publicRoot = await mkdtemp('/dev/shm/tpv-refresh-device-drift-'); } catch { t.skip('No isolated second filesystem available.'); return; }
    if ((await lstat(publicRoot)).dev === (await lstat(f.state)).dev) { t.skip('Fixture roots share one device.'); return; }
    const initialPublic = publicRoot; retained = publicRoot + '-retained'; let changed = false;
    const budget = createRefreshBudget({ stateDirectory: f.state, publicDirectory: publicRoot, availableBytes: async path => {
      if (!changed) { changed = true; await rename(initialPublic, retained!); await symlink(f.publicRoot, initialPublic); }
      if (path === initialPublic) queriedChangedProbe = true;
      return enough;
    } });
    await assert.rejects(budget.check(), errorCode('DRIFT')); assert.equal(queriedChangedProbe, false);
  } finally {
    if (publicRoot) await rm(publicRoot, { recursive: true, force: true }); if (retained) await rm(retained, { recursive: true, force: true });
    await rm(f.root, { recursive: true, force: true });
  }
});

test('projected publication headroom holds before adding parts and never prunes existing history', linux, async () => {
  const f = await fixture();
  try {
    const part = join(f.publicRoot, 'discover-' + 'c'.repeat(64) + '.json'); await sparse(part, 2 * GiB - MiB);
    const budget = createRefreshBudget(f.options); await budget.check();
    await assert.rejects(budget.check({ fullScan: true, additionalPublicBytes: 2 * MiB, additionalPublicFiles: 1 }), errorCode('LIMIT'));
    assert.equal((await lstat(part)).size, 2 * GiB - MiB);
    const admitted = await budget.check({ additionalPublicBytes: 1024, additionalPublicFiles: 1 });
    assert.equal(admitted.fullScan, true); assert.ok(admitted.publicProjection!.allocationMarginBytes >= 64 * 1024);
    await assert.rejects(budget.check({ additionalPublicBytes: 128 * MiB + 64 * 1024 + 1 }), errorCode('UNSAFE'));
    await assert.rejects(budget.check({ additionalPublicFiles: 66 }), errorCode('UNSAFE'));
    const small = createRefreshBudget({ ...f.options, limits: { publicFiles: 2 } });
    await assert.rejects(small.check({ additionalPublicFiles: 2 }), errorCode('LIMIT'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('actual nobody accepts only protected root reconciliation and publisher verifies the exact intent pin', {
  skip: process.platform !== 'linux' || process.getuid?.() !== 0 ? 'Requires root and the existing nobody account.' : false,
}, async () => {
  const exec = promisify(execFile); const f = await fixture(), uid = 65534, gid = 65534;
  try {
    const identity = await exec('/usr/bin/id', ['-u', 'nobody']); assert.equal(Number(identity.stdout.trim()), uid);
    await chmod(f.root, 0o711); await chown(f.state, uid, gid); await chown(f.publicRoot, uid, gid);
    const receipts = await directory(f.state, 'promotion-receipts'); await chown(receipts, uid, gid);
    const receipt = await directory(receipts, 'discover-20261229T000000000Z-aaaaaaaaaaaa-bbbbbbbb'); await chown(receipt, uid, gid);
    const intent = { version: 1, createdAt: '2026-12-29T00:00:00.000Z', outputRoot: f.publicRoot, expectedManifestSha256: null,
      candidateManifestSha256: 'a'.repeat(64), legacySha256: null,
      parts: [{ file: 'discover-' + 'b'.repeat(64) + '.json', sha256: 'b'.repeat(64), bytes: 1 }] };
    const intentData = Buffer.from(JSON.stringify(intent) + '\n'), intentFile = join(receipt, 'intent.json');
    await writeFile(intentFile, intentData, { mode: 0o600 }); await chown(intentFile, uid, gid);
    const proof = { version: 1, resolution: 'not-promoted', intentSha256: createHash('sha256').update(intentData).digest('hex'),
      observedManifestSha256: null, reconciledAt: '2026-12-29T00:01:00.000Z' };
    const reconciliation = join(receipt, 'reconciliation.json'), bundle = join(f.root, 'nonroot-proof.cjs');
    await build({ stdin: { resolveDir: process.cwd(), contents:
      'import {createRefreshBudget} from ' + JSON.stringify(resolve('deploy/song-metadata/refresh-budget.ts')) + ';' +
      'import {assertDiscoverReceiptsReconciled} from ' + JSON.stringify(resolve('deploy/song-metadata/discover-publish.ts')) + ';' +
      '(async()=>{const [state,pub]=process.argv.slice(2);const out={budget:"",publisher:""};' +
      'try{await createRefreshBudget({stateDirectory:state,publicDirectory:pub,availableBytes:async()=>1e12}).check({fullScan:true});out.budget="ok"}catch(e){out.budget=e.code||"rejected"}' +
      'try{await assertDiscoverReceiptsReconciled(state+"/promotion-receipts",{outputRoot:pub});out.publisher="ok"}catch(e){out.publisher=e.code||"rejected"}' +
      'console.log(JSON.stringify(out));})().catch(()=>process.exitCode=1);' },
      outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    await chmod(bundle, 0o444);
    // The pinned development Node may live under private /root/.nvm. Copy only
    // that executable into this owned fixture; installation and permissions stay unchanged.
    const node = join(f.root, 'fixture-node'); await copyFile(process.execPath, node); await chmod(node, 0o555);
    const digest = async (path: string) => { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); };
    assert.equal(await digest(node), await digest(process.execPath));
    const run = async () => JSON.parse((await exec('/usr/sbin/runuser', ['--user', 'nobody', '--', node, bundle, f.state, f.publicRoot], { timeout: 15000 })).stdout);
    await writeFile(reconciliation, JSON.stringify(proof), { mode: 0o444 }); await chown(reconciliation, uid, gid);
    const spoof = await run(); assert.equal(spoof.budget, 'UNSAFE'); assert.equal(spoof.publisher, 'UNCONFIRMED');
    await chown(reconciliation, 0, 0); await chmod(reconciliation, 0o644);
    assert.deepEqual(await run(), { budget: 'ok', publisher: 'ok' });
    await chown(reconciliation, 0, gid); await chmod(reconciliation, 0o640);
    assert.deepEqual(await run(), { budget: 'ok', publisher: 'ok' });
    await chmod(reconciliation, 0o440); assert.deepEqual(await run(), { budget: 'ok', publisher: 'ok' });
    await chown(reconciliation, 0, 0); await chmod(reconciliation, 0o640);
    const wrongGroup = await run(); assert.equal(wrongGroup.budget, 'UNSAFE'); assert.equal(wrongGroup.publisher, 'EACCES');
    await chmod(reconciliation, 0o644);
    await writeFile(reconciliation, JSON.stringify({ ...proof, intentSha256: '0'.repeat(64) }));
    const wrongPin = await run(); assert.equal(wrongPin.budget, 'ok'); assert.equal(wrongPin.publisher, 'UNCONFIRMED');
    await writeFile(reconciliation, JSON.stringify(proof));
    await chmod(reconciliation, 0o666); assert.equal((await run()).budget, 'UNSAFE'); await chmod(reconciliation, 0o444);
    const alias = join(f.root, 'root-proof-link'); await link(reconciliation, alias); assert.equal((await run()).budget, 'UNSAFE'); await rm(alias);
    const other = join(receipt, 'failure.json'); await file(other, '{}', 0o644); assert.equal((await run()).budget, 'UNSAFE');
    assert.equal((await lstat(reconciliation)).uid, 0); assert.equal(await readFile(other, 'utf8'), '{}');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
