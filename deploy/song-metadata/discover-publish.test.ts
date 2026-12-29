import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fullDiscoverProjection, type ExportDiscoverSnapshot } from './discover-projection';
import { createDiscoverPublication } from './discover-shards';
import { DISCOVER_MANIFEST_FILE, DiscoverPublishError, promoteDiscoverBundle, stageDiscoverPublication,
  assertDiscoverReceiptsReconciled, validateDiscoverBundle, validateDiscoverPublication } from './discover-publish';

const generatedAt = '2026-12-29T12:00:00.000Z';
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
function publication(number = 1) {
  const full = fullDiscoverProjection({ revision: '37', catalog: [{ youtubeId: String(number).padStart(11, '0'),
    title: 'Fictional Song ' + number, artist: 'Fictional Artist', brandCode: 'QA' }], bindings: [], facts: [], popularity: [] });
  full.artistReferences = [{ artist: 'Fictional Artist', genres: ['Rock'], metadataEvidence: {
    genres: { basis: 'artist-fallback', source: 'wikidata', ids: ['Q45'] },
  } }];
  return createDiscoverPublication(full, undefined, generatedAt);
}
async function fixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'booth-discover-publish-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const outputRoot = join(path, 'public'), receiptDirectory = join(path, 'receipts');
  await mkdir(outputRoot, { mode: 0o755 });
  await mkdir(receiptDirectory, { mode: 0o700 });
  return { path, outputRoot, receiptDirectory, bundleRoot: join(path, 'candidate') };
}
const options = (f: Awaited<ReturnType<typeof fixture>>, bundle: Awaited<ReturnType<typeof stageDiscoverPublication>>, current: string | null = null) =>
  ({ bundleRoot: bundle.root, outputRoot: f.outputRoot, receiptDirectory: f.receiptDirectory,
    expectedManifestSha256: current, expectedCandidateManifestSha256: bundle.manifestSha256 });
const invalid = (error: unknown) => error instanceof DiscoverPublishError && ['INVALID', 'DRIFT'].includes(error.code);

async function prepare(t: TestContext) {
  const f = await fixture(t);
  return { f, bundle: await stageDiscoverPublication(f.bundleRoot, publication()) };
}

test('stage is new-directory-only and verifies exact canonical evidence-bearing v1 parts', async t => {
  const { f, bundle } = await prepare(t);
  assert.equal(bundle.manifest.catalogRevision, '37');
  assert.equal(bundle.manifest.parts.length, 2);
  assert.equal((await lstat(f.bundleRoot)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(f.bundleRoot)).sort(), [DISCOVER_MANIFEST_FILE, ...bundle.manifest.parts.map(part => part.file)].sort());
  assert.equal((await lstat(join(f.bundleRoot, DISCOVER_MANIFEST_FILE))).mode & 0o777, 0o600);
  assert.equal(bundle.manifestSha256, digest(await readFile(join(f.bundleRoot, DISCOVER_MANIFEST_FILE))));
  await assert.rejects(stageDiscoverPublication(f.bundleRoot, publication()));
  await writeFile(join(f.bundleRoot, 'unexpected.json'), '{}', { mode: 0o600 });
  await assert.rejects(validateDiscoverBundle(f.bundleRoot), invalid);
});

test('promotion installs immutable parts then manifest and preserves legacy bytes, inode and permissions', async t => {
  const { f, bundle } = await prepare(t);
  const legacy = Buffer.from(JSON.stringify({ version: 1, catalogRevision: '16', songs: [] }, null, 2) + '\n');
  const legacyPath = join(f.outputRoot, 'discover-v1.json');
  await writeFile(legacyPath, legacy, { mode: 0o640 });
  const before = await lstat(legacyPath);
  const retained = join(f.outputRoot, 'discover-' + 'a'.repeat(64) + '.json');
  await writeFile(retained, 'old unreferenced immutable part', { mode: 0o444 });
  const outcome = await promoteDiscoverBundle(options(f, bundle));
  assert.equal(outcome.state, 'published');
  assert.equal(outcome.legacySha256, digest(legacy));
  assert.deepEqual(await readFile(legacyPath), legacy);
  const after = await lstat(legacyPath);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode, before.mode);
  assert.equal(after.uid, before.uid);
  assert.equal(await readFile(retained, 'utf8'), 'old unreferenced immutable part');
  assert.deepEqual(await readFile(join(f.outputRoot, DISCOVER_MANIFEST_FILE)), bundle.manifestData);
  assert.equal((await lstat(join(f.outputRoot, DISCOVER_MANIFEST_FILE))).mode & 0o777, 0o444);
  for (const part of bundle.manifest.parts) {
    assert.equal(digest(await readFile(join(f.outputRoot, part.file))), part.sha256);
    assert.equal((await lstat(join(f.outputRoot, part.file))).mode & 0o777, 0o444);
  }
  assert.equal((await lstat(outcome.receiptDirectory)).mode & 0o777, 0o700);
  assert.deepEqual(await readFile(join(outcome.receiptDirectory, 'prior-legacy-v1.json')), legacy);
  assert.equal((await lstat(join(outcome.receiptDirectory, 'intent.json'))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(outcome.receiptDirectory, 'outcome.json'), 'utf8')).state, 'published');
  assert.ok(!(await readdir(f.outputRoot)).some(name => name.endsWith('.tmp')));
});

test('a later promotion retains prior manifest bytes and every previous hash part; same source is unchanged', async t => {
  const { f, bundle } = await prepare(t);
  await promoteDiscoverBundle(options(f, bundle));
  const second = await stageDiscoverPublication(join(f.path, 'candidate-two'), publication(2));
  const outcome = await promoteDiscoverBundle(options(f, second, bundle.manifestSha256));
  assert.equal(outcome.state, 'published');
  assert.deepEqual(await readFile(join(outcome.receiptDirectory, 'prior-manifest.json')), bundle.manifestData);
  for (const part of bundle.manifest.parts) assert.equal(digest(await readFile(join(f.outputRoot, part.file))), part.sha256);
  const unchanged = await promoteDiscoverBundle(options(f, second, second.manifestSha256));
  assert.equal(unchanged.state, 'unchanged');
  assert.equal(digest(await readFile(join(f.outputRoot, DISCOVER_MANIFEST_FILE))), second.manifestSha256);
});

test('current and candidate SHA compare-and-swap failures cannot replace a manifest', async t => {
  const { f, bundle } = await prepare(t);
  await assert.rejects(promoteDiscoverBundle({ ...options(f, bundle), expectedCandidateManifestSha256: 'b'.repeat(64) }), invalid);
  assert.deepEqual(await readdir(f.outputRoot), []);
  await promoteDiscoverBundle(options(f, bundle));
  const second = await stageDiscoverPublication(join(f.path, 'candidate-two'), publication(2));
  await assert.rejects(promoteDiscoverBundle(options(f, second, 'c'.repeat(64))), invalid);
  assert.deepEqual(await readFile(join(f.outputRoot, DISCOVER_MANIFEST_FILE)), bundle.manifestData);
  await assert.rejects(promoteDiscoverBundle({ ...options(f, second), expectedManifestSha256: undefined as unknown as null }), invalid);
});

test('part input drift and immutable target collisions fail closed without manifest promotion', async t => {
  const { f, bundle } = await prepare(t);
  const first = bundle.manifest.parts[0];
  await writeFile(join(f.bundleRoot, first.file), 'wrong bytes');
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), invalid);
  assert.deepEqual(await readdir(f.outputRoot), []);
  await writeFile(join(f.bundleRoot, first.file), bundle.publication.parts[0].data);
  await writeFile(join(f.outputRoot, first.file), 'conflicting immutable bytes', { mode: 0o444 });
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), invalid);
  assert.ok(!(await readdir(f.outputRoot)).includes(DISCOVER_MANIFEST_FILE));
  const receipts = await readdir(f.receiptDirectory);
  const failure = JSON.parse(await readFile(join(f.receiptDirectory, receipts[0], 'failure.json'), 'utf8'));
  assert.equal(failure.state, 'not-promoted');
  assert.deepEqual(await assertDiscoverReceiptsReconciled(f.receiptDirectory), { checked: 1 });
});

test('symlink input roots, symlink parts and hardlinked parts are rejected', async t => {
  const { f, bundle } = await prepare(t);
  const alias = join(f.path, 'alias');
  await symlink(f.bundleRoot, alias, 'dir');
  await assert.rejects(validateDiscoverBundle(alias), invalid);
  const part = bundle.manifest.parts[0], partPath = join(f.bundleRoot, part.file);
  const saved = join(f.path, 'saved-part.json');
  await writeFile(saved, await readFile(partPath), { mode: 0o600 });
  await rm(partPath);
  await symlink(saved, partPath);
  await assert.rejects(validateDiscoverBundle(f.bundleRoot), invalid);
  await rm(partPath);
  await link(saved, partPath);
  await assert.rejects(validateDiscoverBundle(f.bundleRoot), invalid);
});

test('unsafe root custody, symlink targets and private receipts under a public root are rejected', async t => {
  const { f, bundle } = await prepare(t);
  const alias = join(f.path, 'public-alias');
  await symlink(f.outputRoot, alias, 'dir');
  await assert.rejects(promoteDiscoverBundle({ ...options(f, bundle), outputRoot: alias }), invalid);
  await chmod(f.outputRoot, 0o777);
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), invalid);
  await chmod(f.outputRoot, 0o755);
  const exposed = join(f.outputRoot, 'receipts');
  await mkdir(exposed, { mode: 0o700 });
  await assert.rejects(promoteDiscoverBundle({ ...options(f, bundle), receiptDirectory: exposed }), invalid);
  await assert.rejects(promoteDiscoverBundle({ ...options(f, bundle), expectedOwnerUid: (process.getuid?.() ?? 0) + 10000 }), invalid);
});

test('a symlinked publisher lock and invalid installed legacy snapshot are rejected', async t => {
  const { f, bundle } = await prepare(t);
  const outside = join(f.path, 'outside');
  await writeFile(outside, '', { mode: 0o600 });
  await symlink(outside, join(f.outputRoot, '.discover-publish.flock'));
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), invalid);
  await rm(join(f.outputRoot, '.discover-publish.flock'));
  await writeFile(join(f.outputRoot, 'discover-v1.json'), '{"invalid":true}', { mode: 0o644 });
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), invalid);
  assert.ok(!(await readdir(f.outputRoot)).includes(DISCOVER_MANIFEST_FILE));
});

test('kernel-held lock rejects a live contender and releases after the synthetic holder crashes', async t => {
  const { f, bundle } = await prepare(t);
  const lock = join(f.outputRoot, '.discover-publish.flock');
  const script = `const fs=require('node:fs'),cp=require('node:child_process');
const fd=fs.openSync(process.argv[1],'a+',0o600);
const r=cp.spawnSync('/usr/bin/flock',['--exclusive','--nonblock','3'],{stdio:['ignore','ignore','ignore',fd]});
if(r.status!==0)process.exit(2);process.stdout.write('READY\\n');setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['-e', script, lock], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'READY\n');
  await assert.rejects(promoteDiscoverBundle(options(f, bundle)), error => error instanceof DiscoverPublishError && error.code === 'BUSY');
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal((await lstat(lock)).size, 0);
  const outcome = await promoteDiscoverBundle(options(f, bundle));
  assert.equal(outcome.state, 'published');
});

test('pure validator rejects unsafe refs, duplicate JSON keys, forged revision, coverage and extra song fields', () => {
  const current = publication();
  const parts = new Map(current.parts.map(part => [part.file, part.data]));
  const manifest = current.manifest;
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, metadataRevision: 'a'.repeat(64) }), parts), invalid);
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, coverage: { ...manifest.coverage, recordings: 0 } }), parts), invalid);
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, coverage: {
    songs: 0, recordings: 0, genres: 0, styles: 0, moods: 0, unclassified: 0,
  } }), parts), invalid);
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, parts: [{ ...manifest.parts[0], file: '../escape.json' }] }), parts), invalid);
  assert.throws(() => validateDiscoverPublication(Buffer.from(json(manifest).toString().replace('"version":1', '"version":1,"version":1')), parts), invalid);
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, unexpected: true }), parts), invalid);
  const raw = JSON.parse(current.parts[0].data.toString());
  raw.songs[0].privatePath = '/fictional/private/path';
  const altered = json(raw), hash = digest(altered);
  const replaced = { file: 'discover-' + hash + '.json', sha256: hash, bytes: altered.length };
  const fakeManifest = { ...manifest, parts: [replaced, ...manifest.parts.slice(1)] };
  const fakeParts = new Map([[replaced.file, altered], ...current.parts.slice(1).map(part => [part.file, part.data] as [string, Buffer])]);
  assert.throws(() => validateDiscoverPublication(json(fakeManifest), fakeParts), invalid);
});

test('pure validator enforces part, aggregate-byte and source-evidence guards', () => {
  const current = publication(), manifest = current.manifest;
  const parts = new Map(current.parts.map(part => [part.file, part.data]));
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, parts: Array.from({ length: 65 }, (_, index) => ({
    file: 'discover-' + String(index).padStart(64, '0') + '.json', sha256: String(index).padStart(64, '0'), bytes: 1,
  })) }), parts), invalid);
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, parts: Array.from({ length: 33 }, (_, index) => ({
    file: 'discover-' + String(index).padStart(64, '0') + '.json', sha256: String(index).padStart(64, '0'), bytes: 4 * 1024 * 1024,
  })) }), parts), invalid);
  const invalidPart = structuredClone(current.parts[1].snapshot) as ExportDiscoverSnapshot;
  invalidPart.artistReferences![0].metadataEvidence.genres!.ids = ['https://invalid.example/Q45'];
  const data = json(invalidPart), hash = digest(data), reference = { file: 'discover-' + hash + '.json', sha256: hash, bytes: data.length };
  assert.throws(() => validateDiscoverPublication(json({ ...manifest, parts: [manifest.parts[0], reference] }),
    new Map([[current.parts[0].file, current.parts[0].data], [reference.file, data]])), invalid);
});

test('unfinished receipts hold further promotion without a time-based escape', async t => {
  const { f, bundle } = await prepare(t);
  const first = await promoteDiscoverBundle(options(f, bundle));
  await rm(join(first.receiptDirectory, 'outcome.json'));
  const held = (error: unknown) => error instanceof DiscoverPublishError && error.code === 'UNCONFIRMED';
  await assert.rejects(assertDiscoverReceiptsReconciled(f.receiptDirectory), held);
  const second = await stageDiscoverPublication(join(f.path, 'candidate-two'), publication(2));
  await assert.rejects(promoteDiscoverBundle(options(f, second, bundle.manifestSha256)), held);
  assert.equal(digest(await readFile(join(f.outputRoot, DISCOVER_MANIFEST_FILE))), bundle.manifestSha256);
  assert.equal((await readdir(f.receiptDirectory)).length, 1);
  await writeFile(join(first.receiptDirectory, 'failure.json'), json({ version: 1, state: 'unconfirmed',
    candidateManifestSha256: bundle.manifestSha256, code: 'IO' }), { mode: 0o600 });
  await assert.rejects(assertDiscoverReceiptsReconciled(f.receiptDirectory), held);
});

test('root-owned exact-intent reconciliation releases a receipt hold while preserving its uncertainty evidence', {
  skip: process.getuid?.() !== 0 ? 'root-only reconciliation authority fixture' : false,
}, async t => {
  const { f, bundle } = await prepare(t);
  const first = await promoteDiscoverBundle(options(f, bundle));
  await rm(join(first.receiptDirectory, 'outcome.json'));
  await writeFile(join(first.receiptDirectory, 'failure.json'), json({ version: 1, state: 'unconfirmed',
    candidateManifestSha256: bundle.manifestSha256, code: 'IO' }), { mode: 0o600 });
  const file = join(first.receiptDirectory, 'reconciliation.json');
  const reconciliation = { version: 1, resolution: 'published', intentSha256: '0'.repeat(64),
    observedManifestSha256: bundle.manifestSha256, reconciledAt: generatedAt };
  await writeFile(file, json(reconciliation), { mode: 0o600 });
  await assert.rejects(assertDiscoverReceiptsReconciled(f.receiptDirectory), error => error instanceof DiscoverPublishError && error.code === 'UNCONFIRMED');
  reconciliation.intentSha256 = digest(await readFile(join(first.receiptDirectory, 'intent.json')));
  await writeFile(file, json(reconciliation)); await chmod(file, 0o444);
  assert.equal((await lstat(file)).uid, 0);
  assert.deepEqual(await assertDiscoverReceiptsReconciled(f.receiptDirectory), { checked: 1 });
  const second = await stageDiscoverPublication(join(f.path, 'candidate-two'), publication(2));
  assert.equal((await promoteDiscoverBundle(options(f, second, bundle.manifestSha256))).state, 'published');
  assert.ok((await readdir(first.receiptDirectory)).includes('failure.json'));
});

test('missing retained evidence and partial receipt directories remain operator holds', async t => {
  const { f, bundle } = await prepare(t);
  await writeFile(join(f.outputRoot, 'discover-v1.json'), json({ version: 1, catalogRevision: '16', songs: [] }), { mode: 0o644 });
  const first = await promoteDiscoverBundle(options(f, bundle));
  await rm(join(first.receiptDirectory, 'prior-legacy-v1.json'));
  await assert.rejects(assertDiscoverReceiptsReconciled(f.receiptDirectory), error => error instanceof DiscoverPublishError && error.code === 'UNCONFIRMED');
  const orphan = join(f.receiptDirectory, 'discover-20261229T120000000Z-' + 'a'.repeat(12) + '-' + 'b'.repeat(8));
  await mkdir(orphan, { mode: 0o700 });
  await assert.rejects(assertDiscoverReceiptsReconciled(f.receiptDirectory));
});
