import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { extractDiscogsBulk, type DiscogsBulkResult } from './discogs-bulk';
import { intakeDiscogsResult, proveDiscoverReadAccess, validDiscoverReadProofIdentity } from './discogs-intake';
import { acquireKernelFileLock } from './operator-file-lock';
import { fullDiscoverProjection } from './discover-projection';
import { createDiscoverPublication } from './discover-shards';
import { assertDiscoverReceiptsReconciled, stageDiscoverPublication } from './discover-publish';
import { assertDiscogsIntakeReconciled, pinDiscoverRefreshConfiguration, refreshDiscover } from './discover-refresh';

const rootLinux = process.platform === 'linux' && process.getuid?.() === 0;
const worker = { uid: 65534, gid: 65534 };
const generatedAt = '2026-12-29T12:00:00.000Z';
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const canonical = (value: unknown): Buffer => {
  const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted) : item && typeof item === 'object' ?
    Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted((item as Record<string, unknown>)[key])])) : item;
  return Buffer.from(JSON.stringify(sorted(value)).replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
};
const frozen = { revision: '1', catalog: [], bindings: [], facts: [], popularity: [] };
test('read-proof identity requires exact zero effective, permitted and ambient capability masks', () => {
  const value = { uid: worker.uid, gid: worker.gid, groups: [worker.gid],
    capabilities: { CapEff: '0000000000000000', CapPrm: '0000000000000000', CapAmb: '0000000000000000' } };
  assert.equal(validDiscoverReadProofIdentity(value, worker), true);
  for (const name of ['CapEff', 'CapPrm', 'CapAmb'] as const) {
    assert.equal(validDiscoverReadProofIdentity({ ...value, capabilities: { ...value.capabilities, [name]: '0000000000000001' } }, worker), false);
    const missing: Record<string, string> = { ...value.capabilities }; delete missing[name];
    assert.equal(validDiscoverReadProofIdentity({ ...value, capabilities: missing }, worker), false);
  }
  assert.equal(validDiscoverReadProofIdentity({ ...value, capabilities: { ...value.capabilities, CapBnd: '00000000000000eb' } }, worker), false);
  assert.equal(validDiscoverReadProofIdentity({ ...value, groups: [0, worker.gid] }, worker), false);
});
async function fixture(t: TestContext) {
  const root = await mkdtemp('/run/tpv-discogs-intake-qa-'); await chmod(root, 0o711);
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'jobs'), state = join(root, 'refresh'), publicDirectory = join(root, 'public');
  await mkdir(stateDirectory, { mode: 0o711 }); await chmod(stateDirectory, 0o711);
  await mkdir(state, { mode: 0o700 });
  for (const name of ['work', 'promotion-receipts']) await mkdir(join(state, name), { mode: 0o700 });
  await writeFile(join(state, 'refresh.flock'), '', { mode: 0o600 });
  for (const name of ['work', 'promotion-receipts', 'refresh.flock']) await chown(join(state, name), worker.uid, worker.gid);
  await chown(state, worker.uid, worker.gid);
  const records = [{ videoId: 'abcdefghijk', title: 'Fictional Song', artist: 'Fictional Artist' }];
  const rawCatalog = Buffer.concat(records.map(row => json(row))), catalogFile = join(root, 'catalog.jsonl');
  await writeFile(catalogFile, rawCatalog, { mode: 0o600 });
  const gzip = gzipSync(Buffer.from('<releases><release id="12"><title>Fictional Release</title><artists><artist><id>24</id><name>Fictional Artist</name></artist></artists><tracklist><track><position>A</position><title>Fictional Song</title></track></tracklist><genres><genre>Rock</genre></genres><styles><style>Pop Rock</style></styles><master_id>33</master_id></release></releases>'));
  const provenance = { dumpDate: '2026-12-01', sha256: digest(gzip), sourceUrl: 'https://data.discogs.com/?download=' +
    encodeURIComponent('data/2026/discogs_20261201_releases.xml.gz'), catalogRevision: '37' };
  const result = await extractDiscogsBulk([gzip], records, provenance);
  assert.equal(result.candidates.length, 1);
  const jobConfig = { version: 1, attempt: 1, gzipFile: '/mnt/TPV-App-Storage/qa/' + provenance.sha256 + '.xml.gz',
    gzipSha256: provenance.sha256, gzipBytes: gzip.length, catalogFile, catalogSha256: digest(rawCatalog), catalogBytes: rawCatalog.length,
    dumpDate: provenance.dumpDate, catalogRevision: provenance.catalogRevision, mountUuid: '00000000-0000-0000-0000-000000000000',
    nodeSha256: 'a'.repeat(64), extractorSha256: 'b'.repeat(64) };
  const jobConfigFile = join(root, 'job-config.json'); await writeFile(jobConfigFile, json(jobConfig), { mode: 0o600 });
  const inputs = { gzipSha256: jobConfig.gzipSha256, gzipBytes: jobConfig.gzipBytes, catalogSha256: jobConfig.catalogSha256,
    catalogBytes: jobConfig.catalogBytes, dumpDate: jobConfig.dumpDate, catalogRevision: jobConfig.catalogRevision,
    nodeSha256: jobConfig.nodeSha256, extractorSha256: jobConfig.extractorSha256 };
  const inputKey = digest(canonical(inputs)), job = join(stateDirectory, inputKey), attempt = join(job, 'attempt-1');
  await mkdir(job, { mode: 0o711 }); await chmod(job, 0o711); await mkdir(attempt, { mode: 0o711 }); await chmod(attempt, 0o711);
  const evidencePath = join(attempt, 'evidence.json');
  await writeFile(evidencePath, json(result), { mode: 0o440 }); await chmod(evidencePath, 0o440); await chown(evidencePath, 0, worker.gid);
  const terminalPath = join(attempt, 'terminal.json');
  const terminal = { version: 1, status: 'completed', startedAt: '2026-12-29T11:59:00.000Z', inputKey, attempt: 1, inputs,
    configSha256: digest(canonical(jobConfig)), deadlineSeconds: 21600,
    child: { returnCode: 0, reason: null, summary: { ...result.counts, compressedBytes: gzip.length, maxRssKiB: 10000, outputSha256: digest(json(result)) },
      lastProgress: { version: 1, source: 'discogs-bulk', phase: 'complete' }, progressRecords: 3, progressBytes: 250, verifiedPhase: true },
    supervisorSignal: null, evidence: { path: evidencePath, sha256: digest(json(result)), bytes: json(result).length, uid: 0, gid: worker.gid, mode: '0440' },
    verification: { streamComplete: true, gzipAndXmlComplete: true, fullCompressedSha256: gzip.length && digest(gzip), sourceFdConsumedBytes: gzip.length,
      inputMetadataUnchanged: true, outputSha256Matches: true }, finishedAt: generatedAt, durationMs: 1000 };
  const pending = { version: 1, inputKey, attempt: 1, terminalPath, terminalSha256: digest(canonical(terminal)) };
  await writeFile(terminalPath, canonical(terminal), { mode: 0o600 });
  await writeFile(join(stateDirectory, 'intake-pending.json'), canonical(pending), { mode: 0o600 });
  const refreshConfigFile = join(root, 'refresh-config.json');
  const config = { version: 1 as const, mode: 'publish' as const, stateDirectory: state, publicDirectory, reviewedInputFile: join(root, 'reviewed.json') };
  await writeFile(refreshConfigFile, json(config), { mode: 0o640 }); await chmod(refreshConfigFile, 0o640); await chown(refreshConfigFile, 0, worker.gid);
  const projection = fullDiscoverProjection({ revision: '38', catalog: [{ youtubeId: 'abcdefghijk', title: 'Fictional Song', artist: 'Fictional Artist' }],
    bindings: [], facts: [], popularity: [] });
  const publication = createDiscoverPublication(projection, undefined, generatedAt);
  await stageDiscoverPublication(publicDirectory, publication);
  for (const name of await readdir(publicDirectory)) await chown(join(publicDirectory, name), worker.uid, worker.gid);
  await chown(publicDirectory, worker.uid, worker.gid); await chmod(publicDirectory, 0o755);
  const options = { stateDirectory, jobConfigFile, refreshConfigFile, worker, now: () => new Date('2026-12-29T12:01:00.000Z') };
  async function reseal(next: DiscogsBulkResult) {
    await chmod(evidencePath, 0o640); await writeFile(evidencePath, json(next)); await chmod(evidencePath, 0o440);
    terminal.child.summary = { ...next.counts, compressedBytes: gzip.length, maxRssKiB: 10000, outputSha256: digest(json(next)) };
    terminal.evidence.sha256 = digest(json(next)); terminal.evidence.bytes = json(next).length;
    await writeFile(terminalPath, canonical(terminal)); pending.terminalSha256 = digest(canonical(terminal));
    await writeFile(join(stateDirectory, 'intake-pending.json'), canonical(pending));
  }
  return { root, options, config, publication, evidencePath, terminal, pending, result, reseal, state, terminalPath };
}

test('root intake admits only the sealed public pointer, preserves a different current revision and normal timer', { skip: !rootLinux }, async t => {
  const f = await fixture(t), original = await readFile(f.options.refreshConfigFile), current = await readFile(join(f.config.publicDirectory, 'discover-manifest-v1.json'));
  const result = await intakeDiscogsResult(f.options);
  assert.equal(result.status, 'admitted', JSON.stringify(result));
  const installed = JSON.parse(await readFile(f.options.refreshConfigFile, 'utf8'));
  assert.deepEqual(installed, { ...f.config, discogsEvidenceFile: f.evidencePath });
  const info = await lstat(f.options.refreshConfigFile); assert.equal(info.uid, 0); assert.equal(info.gid, worker.gid); assert.equal(info.mode & 0o777, 0o640);
  assert.deepEqual(await readFile(join(f.config.publicDirectory, 'discover-manifest-v1.json')), current);
  assert.equal((await lstat(join(f.state, 'refresh.flock'))).uid, worker.uid);
  await assert.rejects(readFile(join(f.options.stateDirectory, 'intake-pending.json')), { code: 'ENOENT' });
  const receiptRoot = join(f.options.stateDirectory, 'intake-receipts', f.pending.inputKey + '-attempt-1');
  assert.deepEqual(await readFile(join(receiptRoot, 'prior-config.json')), original);
  assert.equal(JSON.parse(await readFile(join(receiptRoot, 'outcome.json'), 'utf8')).nextRefresh, 'normal-timer');
  assert.equal((await intakeDiscogsResult(f.options)).status, 'absent');
});

test('a busy kernel lock changes no config and retries at most twelve times within two hours', { skip: !rootLinux }, async t => {
  const f = await fixture(t), original = await readFile(f.options.refreshConfigFile);
  const lease = await acquireKernelFileLock(join(f.state, 'refresh.flock'), { expectedOwnerUid: worker.uid });
  try {
    for (let count = 1; count <= 12; count++) {
      const result = await intakeDiscogsResult(f.options);
      assert.equal(result.status, count < 12 ? 'busy' : 'held', JSON.stringify(result));
      if (count < 12) assert.equal(result.busyAttempts, count);
    }
  } finally { await lease.close(); }
  assert.equal((await intakeDiscogsResult(f.options)).status, 'closed');
  assert.deepEqual(await readFile(f.options.refreshConfigFile), original);
  assert.equal(JSON.parse(await readFile(join(f.options.stateDirectory, 'intake-retry.json'), 'utf8')).busyAttempts, 12);
  const f2 = await fixture(t);
  const late = await intakeDiscogsResult({ ...f2.options, now: () => new Date('2026-12-29T14:00:00.000Z') });
  assert.equal(late.code, 'RETRY_EXHAUSTED');
});

test('full config byte drift is caught under the shared lock and again immediately before rename', { skip: !rootLinux }, async t => {
  for (const hook of ['beforeLock', 'beforeRename'] as const) {
    const f = await fixture(t), replacement = Buffer.from(JSON.stringify({ ...f.config, mode: 'stage' }) + '\n');
    const result = await intakeDiscogsResult({ ...f.options, [hook]: async () => { await writeFile(f.options.refreshConfigFile, replacement); } });
    assert.equal(result.status, 'held'); assert.equal(result.code, 'INPUT_DRIFT');
    assert.deepEqual(await readFile(f.options.refreshConfigFile), replacement);
    assert.ok(await readFile(join(f.options.stateDirectory, 'intake-pending.json')));
    assert.equal((await intakeDiscogsResult(f.options)).status, 'closed');
  }
});

test('an interrupted rename acknowledgement is permanently unconfirmed and never retried', { skip: !rootLinux }, async t => {
  const f = await fixture(t); let commits = 0;
  const result = await intakeDiscogsResult({ ...f.options, afterRename: async () => { commits++; throw new Error('lost confirmation'); } });
  assert.equal(result.status, 'unconfirmed'); assert.equal(result.code, 'POST_RENAME_UNCONFIRMED');
  assert.equal(JSON.parse(await readFile(f.options.refreshConfigFile, 'utf8')).discogsEvidenceFile, f.evidencePath);
  assert.ok(await readFile(join(f.options.stateDirectory, 'intake-pending.json')));
  assert.equal((await intakeDiscogsResult({ ...f.options, afterRename: async () => { commits++; } })).status, 'closed');
  assert.equal(commits, 1);
  // A fresh worker sees the new config bytes, but cannot publish through an unresolved root intake.
  const pinned = await pinDiscoverRefreshConfiguration(f.options.refreshConfigFile); let providerCalls = 0;
  await chown(f.state, 0, 0); await chown(join(f.state, 'refresh.flock'), 0, 0);
  await assert.rejects(refreshDiscover(pinned.config, { reviewed: frozen, configurationGuard: pinned.assertCurrent,
    intakeGuard: () => assertDiscogsIntakeReconciled(f.options.stateDirectory),
    catalog: async () => { providerCalls++; throw new Error('must not run'); }, wikidata: async () => { providerCalls++; throw new Error('must not run'); } }), /reconciliation/);
  assert.equal(providerCalls, 0);
});

test('fixed intake admission checks only root metadata; missing state passes and unsafe/symlink states hold', { skip: !rootLinux }, async t => {
  const f = await fixture(t);
  await assertDiscogsIntakeReconciled(join(f.root, 'not-installed'));
  await assert.rejects(assertDiscogsIntakeReconciled(f.options.stateDirectory), /reconciliation/);
  const separate = join(f.root, 'empty-state'); await mkdir(separate, { mode: 0o711 }); await chmod(separate, 0o711);
  await assertDiscogsIntakeReconciled(separate);
  await symlink(f.options.stateDirectory, join(f.root, 'state-link'));
  await assert.rejects(assertDiscogsIntakeReconciled(join(f.root, 'state-link')), /Unsafe/);
  await chmod(separate, 0o700); await assert.rejects(assertDiscogsIntakeReconciled(separate), /Unsafe/);
});

test('wrong terminal proof, source scope and unexportable source IDs fail before the config changes', { skip: !rootLinux }, async t => {
  for (const variant of ['terminal', 'scope', 'id', 'snapshot', 'licence'] as const) {
    const f = await fixture(t), original = await readFile(f.options.refreshConfigFile);
    if (variant === 'terminal') {
      f.terminal.verification.gzipAndXmlComplete = false;
      await writeFile(f.terminalPath, canonical(f.terminal)); f.pending.terminalSha256 = digest(canonical(f.terminal));
      await writeFile(join(f.options.stateDirectory, 'intake-pending.json'), canonical(f.pending));
    } else {
      const next = structuredClone(f.result);
      if (variant === 'scope') next.candidates[0].videoIds = ['zzzzzzzzzzz'];
      if (variant === 'id') next.candidates[0].support[0].releaseId = '1234567890123456789';
      if (variant === 'snapshot') next.provenance.catalogSha256 = 'c'.repeat(64);
      if (variant === 'licence') (next.provenance as { licence: string }).licence = 'unknown';
      await f.reseal(next);
    }
    const outcome = await intakeDiscogsResult(f.options); assert.equal(outcome.status, 'held', JSON.stringify(outcome));
    assert.deepEqual(await readFile(f.options.refreshConfigFile), original);
  }
});

test('sealed filename symlinks, wrong file group and unreadable root-only ancestry are held', { skip: !rootLinux }, async t => {
  for (const variant of ['symlink', 'group', 'ancestor'] as const) {
    const f = await fixture(t), original = await readFile(f.options.refreshConfigFile);
    if (variant === 'symlink') { await rename(f.evidencePath, f.evidencePath + '.saved'); await symlink(f.evidencePath + '.saved', f.evidencePath); }
    if (variant === 'group') await chown(f.evidencePath, 0, 0);
    if (variant === 'ancestor') await chmod(join(f.options.stateDirectory, f.pending.inputKey), 0o700);
    const outcome = await intakeDiscogsResult(f.options); assert.equal(outcome.status, 'held', JSON.stringify(outcome));
    assert.deepEqual(await readFile(f.options.refreshConfigFile), original);
    if (variant === 'ancestor') assert.equal(outcome.code, 'WORKER_READ_DENIED');
  }
});

test('timeout and abort SIGKILL and reap an actual stopped proof child after its UID drop', { skip: !rootLinux }, async t => {
  const f = await fixture(t), data = await readFile(f.evidencePath);
  for (const mode of ['timeout', 'abort'] as const) {
    const controller = new AbortController(); let pid: number | undefined; const started = Date.now();
    await assert.rejects(proveDiscoverReadAccess([{ path: f.evidencePath, sha256: digest(data), bytes: data.length }], worker,
      { timeoutMs: 1000, signal: controller.signal, onReady: value => {
        pid = value; process.kill(value, 'SIGSTOP'); if (mode === 'abort') controller.abort();
      } }), { code: 'WORKER_READ_DENIED' });
    assert.ok(pid, 'the fixed proof child reported its actual dropped UID/GID before it was stopped');
    assert.ok(Date.now() - started < 5000, 'the proof deadline bounds stopped child cleanup');
    assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' }, 'promise settlement follows child reaping, with no stopped orphan');
  }
});

test('unresolved publisher receipts, staged work and missing worker lock retain the pending handoff', { skip: !rootLinux }, async t => {
  for (const variant of ['receipt', 'work', 'staged', 'lock'] as const) {
    const f = await fixture(t), original = await readFile(f.options.refreshConfigFile);
    if (variant === 'receipt') { const path = join(f.state, 'promotion-receipts', 'unknown'); await mkdir(path, { mode: 0o700 }); await chown(path, worker.uid, worker.gid); }
    if (variant === 'work') await writeFile(join(f.state, 'work', 'pending'), 'x');
    if (variant === 'staged') await writeFile(join(f.state, 'staged-hold.json'), '{}');
    if (variant === 'lock') await chown(join(f.state, 'refresh.flock'), 0, 0);
    const outcome = await intakeDiscogsResult(f.options); assert.equal(outcome.status, 'held');
    assert.deepEqual(await readFile(f.options.refreshConfigFile), original);
    assert.ok(await readFile(join(f.options.stateDirectory, 'intake-pending.json')));
  }
});

test('worker-owned receipt preflight accepts root group-readable reconciliation and rejects the wrong UID', { skip: !rootLinux }, async t => {
  const f = await fixture(t), receipts = join(f.state, 'promotion-receipts');
  const child = join(receipts, 'discover-20261229T120000000Z-aaaaaaaaaaaa-bbbbbbbb');
  await mkdir(child, { mode: 0o700 }); await chown(child, worker.uid, worker.gid);
  const intent = { version: 1, createdAt: generatedAt, outputRoot: f.config.publicDirectory, expectedManifestSha256: null,
    candidateManifestSha256: 'a'.repeat(64), legacySha256: null, parts: f.publication.manifest.parts };
  await writeFile(join(child, 'intent.json'), json(intent), { mode: 0o600 }); await chown(join(child, 'intent.json'), worker.uid, worker.gid);
  const reconciliation = json({ version: 1, resolution: 'not-promoted', intentSha256: digest(json(intent)), observedManifestSha256: null, reconciledAt: generatedAt });
  await writeFile(join(child, 'reconciliation.json'), reconciliation, { mode: 0o440 }); await chmod(join(child, 'reconciliation.json'), 0o440);
  await chown(join(child, 'reconciliation.json'), 0, worker.gid);
  assert.deepEqual(await assertDiscoverReceiptsReconciled(receipts, { outputRoot: f.config.publicDirectory, expectedOwnerUid: worker.uid }), { checked: 1 });
  await proveDiscoverReadAccess([{ path: join(child, 'reconciliation.json'), sha256: digest(reconciliation), bytes: reconciliation.length }], worker);
  await assert.rejects(assertDiscoverReceiptsReconciled(receipts));
  await assert.rejects(assertDiscoverReceiptsReconciled(receipts, { expectedOwnerUid: worker.uid - 1 }));
  await assert.rejects(assertDiscoverReceiptsReconciled(receipts, { expectedOwnerUid: -1 }));
  assert.equal((await intakeDiscogsResult(f.options)).status, 'admitted');
});

test('root-held config snapshot blocks a stale normal refresh before catalog or provider work', { skip: !rootLinux }, async t => {
  const f = await fixture(t), pinned = await pinDiscoverRefreshConfiguration(f.options.refreshConfigFile); let called = 0;
  await writeFile(f.options.refreshConfigFile, json({ ...f.config, discogsEvidenceFile: f.evidencePath }));
  await assert.rejects(pinned.assertCurrent(), /changed/);
  // Keep the fixture job state root-owned for the ordinary in-process runner; no actual service is invoked.
  await chown(f.state, 0, 0); await chown(join(f.state, 'refresh.flock'), 0, 0);
  await assert.rejects(refreshDiscover(pinned.config, { reviewed: frozen, configurationGuard: pinned.assertCurrent,
    catalog: async () => { called++; throw new Error('must not run'); }, wikidata: async () => { called++; throw new Error('must not run'); } }), /changed/);
  assert.equal(called, 0);
});

test('unprivileged CLI rejects before reading any fixed production path', { skip: !rootLinux }, async () => {
  const program = `const m=await import(${JSON.stringify(new URL('./discogs-intake.ts', import.meta.url).href)});process.setgroups([]);process.setgid(65534);process.setuid(65534);m.intakeDiscogsResult({}).then(()=>process.exit(2),e=>{process.stdout.write(e.code||'UNKNOWN')})`;
  const result = await new Promise<{ code: number | null; text: string }>((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { cwd: process.cwd(), env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = ''; child.stdout.on('data', data => { text += data; }); child.stderr.on('data', data => { text += data; });
    child.on('error', reject); child.on('close', code => accept({ code, text }));
  });
  assert.equal(result.code, 0); assert.equal(result.text, 'ROOT_REQUIRED');
});
