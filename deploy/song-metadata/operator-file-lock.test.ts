import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { acquireKernelFileLock, KernelFileLockError, withKernelFileLock } from './operator-file-lock';
const code = (value: string) => (error: unknown) => error instanceof KernelFileLockError && error.code === value;
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'booth-operator-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, path: join(root, '.operator.flock') };
}

test('persistent kernel lock is exclusive, identity checked and reusable without deleting the file', async t => {
  const f = await fixture(t), lease = await acquireKernelFileLock(f.path);
  const before = await lstat(f.path);
  assert.equal(before.mode & 0o777, 0o600);
  await lease.assertHeld();
  await assert.rejects(acquireKernelFileLock(f.path), code('BUSY'));
  await lease.close();
  await assert.rejects(lease.assertHeld(), code('DRIFT'));
  await withKernelFileLock(f.path, async next => { await next.assertHeld(); });
  assert.equal((await lstat(f.path)).ino, before.ino);
  assert.equal((await readFile(f.path)).length, 0);
});

test('callback failure closes the lease and pre-aborted acquisition does not create a file', async t => {
  const f = await fixture(t), controller = new AbortController();
  controller.abort();
  await assert.rejects(acquireKernelFileLock(f.path, { signal: controller.signal }), code('ABORTED'));
  await assert.rejects(lstat(f.path));
  await assert.rejects(withKernelFileLock(f.path, async () => { throw new Error('fictional caller failure'); }), /fictional caller failure/);
  const lease = await acquireKernelFileLock(f.path); await lease.close();
});

test('abort does not silently release a live caller lease', async t => {
  const f = await fixture(t), controller = new AbortController();
  const lease = await acquireKernelFileLock(f.path, { signal: controller.signal });
  controller.abort();
  await assert.rejects(lease.assertHeld(), code('ABORTED'));
  await assert.rejects(acquireKernelFileLock(f.path), code('BUSY'));
  await lease.close();
  const next = await acquireKernelFileLock(f.path); await next.close();
});

test('symlink, hardlink, nonempty and unsafe permissions fail closed', async t => {
  const f = await fixture(t), other = join(f.root, 'other');
  await writeFile(other, '', { mode: 0o600 });
  await symlink(other, f.path);
  await assert.rejects(acquireKernelFileLock(f.path), code('INVALID'));
  await rm(f.path); await link(other, f.path);
  await assert.rejects(acquireKernelFileLock(f.path), code('INVALID'));
  await rm(f.path); await writeFile(f.path, 'not a lock', { mode: 0o600 });
  await assert.rejects(acquireKernelFileLock(f.path), code('INVALID'));
  await writeFile(f.path, ''); await chmod(f.path, 0o644);
  await assert.rejects(acquireKernelFileLock(f.path), code('INVALID'));
  await chmod(f.root, 0o777);
  await assert.rejects(acquireKernelFileLock(f.path), code('INVALID'));
});

test('replacing a held path is detected and a symlinked ancestor cannot be used', async t => {
  const f = await fixture(t), lease = await acquireKernelFileLock(f.path);
  await rename(f.path, join(f.root, 'old'));
  await writeFile(f.path, '', { mode: 0o600 });
  await assert.rejects(lease.assertHeld(), code('DRIFT'));
  await lease.close();
  const directory = join(f.root, 'real'); await mkdir(directory, { mode: 0o700 });
  const alias = join(f.root, 'alias'); await symlink(directory, alias, 'dir');
  await assert.rejects(acquireKernelFileLock(join(alias, 'lock')), code('INVALID'));
});

test('SIGKILL of an owned synthetic lock holder releases the inherited open-file-description lock', async t => {
  const f = await fixture(t);
  const script = `const fs=require('node:fs'),cp=require('node:child_process');const fd=fs.openSync(process.argv[1],'a+',0o600);
const r=cp.spawnSync('/usr/bin/flock',['--exclusive','--nonblock','3'],{stdio:['ignore','ignore','ignore',fd]});
if(r.status!==0)process.exit(2);process.stdout.write('READY\\n');setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['-e', script, f.path], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'READY\n');
  await assert.rejects(acquireKernelFileLock(f.path), code('BUSY'));
  child.kill('SIGKILL'); await once(child, 'exit');
  const lease = await acquireKernelFileLock(f.path); await lease.assertHeld(); await lease.close();
});
