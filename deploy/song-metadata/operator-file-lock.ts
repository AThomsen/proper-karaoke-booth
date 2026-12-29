import { spawn } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export class KernelFileLockError extends Error {
  constructor(public readonly code: 'BUSY' | 'INVALID' | 'DRIFT' | 'ABORTED', message: string) { super(message); }
}
export type KernelFileLock = { assertHeld(): Promise<void>; close(): Promise<void> };
export type KernelFileLockOptions = { signal?: AbortSignal; expectedOwnerUid?: number };
const ownUid = () => process.getuid?.() ?? 0;
const abort = (signal: AbortSignal | undefined) => { if (signal?.aborted) throw new KernelFileLockError('ABORTED', 'The operator lock request was aborted.'); };

async function ancestry(path: string, expectedOwnerUid: number) {
  let component: string = sep;
  for (const part of dirname(path).split(sep).filter(Boolean)) {
    component = join(component, part);
    const info = await lstat(component);
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, ownUid(), expectedOwnerUid].includes(info.uid) ||
        (info.mode & 0o022) && !(component !== dirname(path) && (info.mode & 0o1000)))
      throw new KernelFileLockError('INVALID', 'The operator lock requires real directories with trusted custody.');
  }
  if (await realpath(dirname(path)) !== dirname(path)) throw new KernelFileLockError('INVALID', 'The operator lock ancestry is not canonical.');
}
function safeInfo(info: Stats, expectedOwnerUid: number) {
  return info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size === 0 &&
    (info.mode & 0o777) === 0o600 && [expectedOwnerUid, ownUid()].includes(info.uid);
}

/**
 * Linux flock on an inherited open-file description. The parent retains the lock after flock exits.
 * Closing/crashing releases the kernel lease; the persistent empty file is never unlinked or age-bypassed.
 * Abort is checked at acquisition/assertHeld; it never releases a live callback's lease behind its back.
 */
export async function acquireKernelFileLock(path: string, options: KernelFileLockOptions = {}): Promise<KernelFileLock> {
  const uid = options.expectedOwnerUid ?? ownUid();
  if (process.platform !== 'linux' || !isAbsolute(path) || path !== resolve(path) ||
      !Number.isSafeInteger(uid) || uid < 0 || uid > 0xffffffff)
    throw new KernelFileLockError('INVALID', 'The operator lock requires a canonical Linux path and owner UID.');
  abort(options.signal);
  await ancestry(path, uid);
  let before: Stats | null;
  try { before = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; before = null; }
  if (before && !safeInfo(before, uid)) throw new KernelFileLockError('INVALID', 'The persistent operator lock file is unsafe.');
  const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let held = false;
  try {
    const original = await handle.stat();
    if (!safeInfo(original, uid) || before && (before.dev !== original.dev || before.ino !== original.ino))
      throw new KernelFileLockError('DRIFT', 'The operator lock identity changed.');
    const checked = async () => {
      abort(options.signal);
      await ancestry(path, uid);
      const [current, descriptor] = await Promise.all([lstat(path), handle.stat()]);
      if (!safeInfo(current, uid) || !safeInfo(descriptor, uid) || current.dev !== original.dev || current.ino !== original.ino ||
          descriptor.dev !== original.dev || descriptor.ino !== original.ino)
        throw new KernelFileLockError('DRIFT', 'The held operator lock path or descriptor changed.');
    };
    await checked();
    await new Promise<void>((accept, reject) => {
      const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '73', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', handle.fd], timeout: 5000, signal: options.signal });
      child.once('error', () => reject(new KernelFileLockError(options.signal?.aborted ? 'ABORTED' : 'INVALID', 'The kernel lock operation failed.')));
      child.once('exit', code => code === 0 ? accept() : reject(new KernelFileLockError(code === 73 ? 'BUSY' : options.signal?.aborted ? 'ABORTED' : 'INVALID',
        'The kernel lock is busy or unavailable.')));
    });
    await checked();
    held = true;
    return {
      assertHeld: async () => {
        if (!held) throw new KernelFileLockError('DRIFT', 'The operator lock descriptor has already closed.');
        await checked();
      },
      close: async () => { if (held) { held = false; await handle.close(); } },
    };
  } catch (error) { await handle.close(); throw error; }
}

export async function withKernelFileLock<T>(path: string, callback: (lease: KernelFileLock) => Promise<T>, options: KernelFileLockOptions = {}): Promise<T> {
  const lease = await acquireKernelFileLock(path, options);
  try { await lease.assertHeld(); return await callback(lease); }
  finally { await lease.close(); }
}
