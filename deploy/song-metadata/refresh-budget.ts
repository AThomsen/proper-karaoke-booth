/** Metadata-only admission checks. Caller holds the refresh kernel job lock. Never deletes or reads file contents. */
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, realpath, statfs } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const MiB = 1024 ** 2, GiB = 1024 ** 3;
export const REFRESH_FREE_FLOOR = 5 * GiB;
export const REFRESH_WORKSPACE_MARGIN = 512 * MiB;
const defaults = { cacheBytes: 256 * MiB, workBytes: 256 * MiB, privateBytes: 512 * MiB, privateFiles: 100_000,
  receiptBytes: 256 * MiB, receiptFiles: 20_000, publicBytes: 2 * GiB, publicFiles: 5_000,
  directories: 20_000, depth: 32, rescanEveryChecks: 100 } as const;
type Limits = { [K in keyof typeof defaults]: number };
type Category = 'cache' | 'work' | 'receipts' | 'public';
export type RefreshBudgetUsage = { apparentBytes: number; allocatedBytes: number; chargedBytes: number; files: number; directories: number };
export type RefreshBudgetSummary = { version: 1; checkedAt: string; measuredAt: string; fullScan: boolean; checksSinceScan: number;
  usage: Record<Category, RefreshBudgetUsage>; filesystems: { device: string; availableBytes: number; requiredBytes: number; roles: string[] }[];
  publicProjection?: { additionalBytes: number; allocationMarginBytes: number; additionalFiles: number; chargedBytes: number; files: number } };
export type RefreshBudgetCheckOptions = { fullScan?: boolean; additionalPublicBytes?: number; additionalPublicFiles?: number };
export class RefreshBudgetError extends Error {
  constructor(public readonly code: 'UNSAFE' | 'DRIFT' | 'LIMIT' | 'SPACE', message: string) { super(message); }
}
export type RefreshBudgetOptions = {
  stateDirectory: string; publicDirectory: string; expectedOwnerUid?: number; publicOwnerUid?: number;
  limits?: Partial<Limits>; assertHeld?: () => Promise<void>;
  /** Isolated-test capacity hook. Production omits it and reads actual statfs. */
  availableBytes?: (path: string, device: string) => Promise<number>;
};
type Root = { path: string; category?: Category; role: string; uid: number; private: boolean; required: boolean };
type Identity = { dev: number; ino: number };
type DeviceProbe = { path: string; identity: Identity; roles: Set<string> };
const fail = (code: RefreshBudgetError['code'], message: string): never => { throw new RefreshBudgetError(code, message); };
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
const inode = (info: Stats) => info.dev + ':' + info.ino;
const validUid = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
const blank = (): RefreshBudgetUsage => ({ apparentBytes: 0, allocatedBytes: 0, chargedBytes: 0, files: 0, directories: 0 });
async function maybeStat(path: string) {
  try { return await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
function directorySafe(info: Stats, uid: number, privateMode: boolean) {
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || info.mode & (privateMode ? 0o077 : 0o022))
    fail('UNSAFE', 'Refresh budget directory custody is unsafe.');
}
async function ancestors(path: string, uid: number) {
  let current: string = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part); const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, uid, process.getuid!()].includes(info.uid) ||
        info.mode & 0o022 && !(current !== path && info.mode & 0o1000))
      fail('UNSAFE', 'Refresh budget paths require trusted real directory ancestry.');
  }
}
function publicName(name: string, info: Stats) {
  const lock = name === '.discover-publish.flock';
  if (!(name === 'discover-manifest-v1.json' || name === 'discover-v1.json' || /^discover-[a-f0-9]{64}\.json$/.test(name) || lock) ||
      (lock ? info.size !== 0 || (info.mode & 0o777) !== 0o600 : info.size < 1))
    fail('UNSAFE', 'Unexpected public Discover artifact; operator reconciliation is required.');
}

/**
 * First/full and every hundredth subsequent check scan only designated trees.
 * Every check protects root and all encountered filesystems with the fixed floor
 * plus workspace margin. Usage between full scans is the last measured snapshot,
 * not a filesystem quota: callers force full scans before admission and promotion.
 */
export function createRefreshBudget(options: RefreshBudgetOptions) {
  const uid = options.expectedOwnerUid ?? process.getuid?.() ?? 0, publicUid = options.publicOwnerUid ?? uid;
  const readableGroups = new Set([process.getgid?.(), ...(process.getgroups?.() ?? [])]);
  const limits: Limits = { ...defaults, ...options.limits };
  if (process.platform !== 'linux' || !validUid(uid) || !validUid(publicUid)) fail('UNSAFE', 'Refresh budgets require a Linux operator and valid owner UID.');
  for (const path of [options.stateDirectory, options.publicDirectory])
    if (!isAbsolute(path) || resolve(path) !== path || path.length > 4096 || /[\p{Cc}\p{Cs}]/u.test(path)) fail('UNSAFE', 'Use canonical absolute refresh budget roots.');
  if (options.stateDirectory === options.publicDirectory || options.stateDirectory.startsWith(options.publicDirectory + sep) || options.publicDirectory.startsWith(options.stateDirectory + sep))
    fail('UNSAFE', 'Refresh state and public roots must be separate.');
  for (const key of Object.keys(limits) as (keyof Limits)[])
    if (!(key in defaults) || !Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > defaults[key]) fail('UNSAFE', 'Invalid bounded refresh budget limit.');
  const roots: Root[] = [
    { path: options.stateDirectory, role: 'state', uid, private: true, required: true },
    { path: options.publicDirectory, category: 'public', role: 'public', uid: publicUid, private: false, required: true },
    ...['wikidata-cache', 'acousticbrainz-cache'].map(name => ({ path: join(options.stateDirectory, name), category: 'cache' as const, role: name, uid, private: true, required: false })),
    { path: join(options.stateDirectory, 'work'), category: 'work', role: 'work', uid, private: true, required: false },
    ...['receipts', 'summaries', 'promotion-receipts'].map(name => ({ path: join(options.stateDirectory, name), category: 'receipts' as const, role: name, uid, private: true, required: false })),
  ];
  const pinned = new Map<string, Identity>();
  let measured: { usage: Record<Category, RefreshBudgetUsage>; measuredAt: string } | undefined;
  let checksSinceScan = 0, tail: Promise<unknown> = Promise.resolve();
  let knownDevices = new Map<string, DeviceProbe>();
  function remember(devices: typeof knownDevices, path: string, info: Stats, role: string) {
    const key = String(info.dev), prior = devices.get(key);
    if (prior) prior.roles.add(role); else devices.set(key, { path, identity: { dev: info.dev, ino: info.ino }, roles: new Set([role]) });
  }
  async function rootIdentity(root: Root) {
    const info = await maybeStat(root.path), prior = pinned.get(root.path);
    if (!info) { if (root.required || prior) fail('DRIFT', 'An observed refresh directory disappeared.'); return; }
    await ancestors(root.path, root.uid); directorySafe(info, root.uid, root.private);
    if (await realpath(root.path) !== root.path) fail('UNSAFE', 'Refresh budget root is not canonical.');
    if (prior && !same(prior, info)) fail('DRIFT', 'An observed refresh directory inode changed.');
    if (!prior) pinned.set(root.path, { dev: info.dev, ino: info.ino });
    return info;
  }
  function enforce(usage: Record<Category, RefreshBudgetUsage>) {
    const bytes = (category: Category) => usage[category].chargedBytes;
    if (bytes('cache') > limits.cacheBytes || bytes('work') > limits.workBytes ||
        Math.max(usage.cache.apparentBytes + usage.work.apparentBytes, usage.cache.allocatedBytes + usage.work.allocatedBytes) > limits.privateBytes ||
        usage.cache.files + usage.work.files > limits.privateFiles || bytes('receipts') > limits.receiptBytes || usage.receipts.files > limits.receiptFiles ||
        bytes('public') > limits.publicBytes || usage.public.files > limits.publicFiles)
      fail('LIMIT', 'Refresh storage budget exceeded; retain data for operator review.');
  }
  async function scan() {
    const usage = { cache: blank(), work: blank(), receipts: blank(), public: blank() };
    const devices = new Map<string, DeviceProbe>(), seen = new Set<string>(); let directoryCount = 0;
    const rootFs = await lstat('/'); remember(devices, '/', rootFs, 'root-filesystem');
    function count(info: Stats, category: Category, file: boolean) {
      if (![info.size, info.blocks].every(value => Number.isSafeInteger(value) && value >= 0)) fail('UNSAFE', 'Invalid filesystem allocation metadata.');
      const value = usage[category]; value.apparentBytes += info.size; value.allocatedBytes += info.blocks * 512;
      value.chargedBytes = Math.max(value.apparentBytes, value.allocatedBytes); if (file) value.files++; else value.directories++;
      if (![value.apparentBytes, value.allocatedBytes].every(Number.isSafeInteger)) fail('LIMIT', 'Refresh byte accounting exceeded its bound.');
      enforce(usage);
    }
    async function walk(path: string, category: Category, owner: number, privateMode: boolean, depth: number, initial: Stats) {
      if (depth > limits.depth || ++directoryCount > limits.directories) fail('LIMIT', 'Refresh directory traversal exceeds its bound.');
      const descriptor = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const before = await descriptor.stat(); directorySafe(before, owner, privateMode);
        if (!same(before, initial)) fail('DRIFT', 'Refresh directory changed while opening.');
        if (seen.has(inode(before))) fail('UNSAFE', 'Duplicate refresh directory identity.'); seen.add(inode(before)); count(before, category, false);
        remember(devices, path, before, category);
        const entries = await opendir('/proc/self/fd/' + descriptor.fd, { bufferSize: 32 });
        for await (const entry of entries) {
          const scoped = '/proc/self/fd/' + descriptor.fd + '/' + entry.name, named = join(path, entry.name);
          const info = await lstat(scoped);
          if (info.isSymbolicLink()) fail('UNSAFE', 'Refresh storage contains a symbolic link.');
          if (info.isDirectory()) {
            if (category === 'public') fail('UNSAFE', 'Unexpected public Discover directory.');
            directorySafe(info, owner, true); await walk(named, category, owner, true, depth + 1, info); continue;
          }
          const reconciliation = category === 'receipts' && /^discover-\d{8}T\d{9}Z-[a-f0-9]{12}-[a-f0-9]{8}\/reconciliation\.json$/
            .test(relative(join(options.stateDirectory, 'promotion-receipts'), named).split(sep).join('/'));
          // Only this exact private publisher role may belong to root while
          // the worker owns its parents. Publisher subsequently validates its
          // schema and exact intent/content hashes; this scan reads metadata only.
          const rootReconciliation = reconciliation && info.uid === 0 && info.size > 0 && info.size <= 4096 &&
            ([0o444, 0o644].includes(info.mode & 0o777) || [0o440, 0o640].includes(info.mode & 0o777) && readableGroups.has(info.gid));
          const ownerAllowed = reconciliation && owner !== 0 ? rootReconciliation :
            info.uid === owner || category === 'public' && info.uid === 0;
          if (!info.isFile() || info.nlink !== 1 || !ownerAllowed || info.mode & 0o022)
            fail('UNSAFE', 'Refresh storage contains an unsafe file, hard link or nonregular entry.');
          if (category === 'public') publicName(entry.name, info);
          if (seen.has(inode(info))) fail('UNSAFE', 'Duplicate refresh file identity.'); seen.add(inode(info));
          const file = await open(scoped, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const after = await file.stat(), pathAfter = await lstat(named);
            if (!same(after, info) || !same(pathAfter, info) || !pathAfter.isFile() || after.nlink !== 1 || after.size !== info.size ||
                after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || after.uid !== info.uid || after.mode !== info.mode)
              fail('DRIFT', 'Refresh file metadata changed during its scan.');
            count(after, category, true); remember(devices, named, after, category);
          } finally { await file.close(); }
        }
        const after = await descriptor.stat(), named = await lstat(path);
        if (!same(after, before) || !same(named, before) || named.isSymbolicLink() || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
          fail('DRIFT', 'Refresh directory changed during its scan.');
      } finally { await descriptor.close(); }
    }
    for (const root of roots) {
      const info = await rootIdentity(root); if (!info) continue;
      remember(devices, root.path, info, root.role);
      if (root.category) await walk(root.path, root.category, root.uid, root.private, 0, info);
    }
    knownDevices = devices; measured = { usage, measuredAt: new Date().toISOString() }; checksSinceScan = 0;
  }
  async function runCheck(options: RefreshBudgetCheckOptions) {
    if (!options || Object.keys(options).some(key => !['fullScan', 'additionalPublicBytes', 'additionalPublicFiles'].includes(key)) ||
        options.fullScan !== undefined && typeof options.fullScan !== 'boolean') fail('UNSAFE', 'Invalid refresh budget check options.');
    const additionalBytes = options.additionalPublicBytes ?? 0, additionalFiles = options.additionalPublicFiles ?? 0;
    if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0 || additionalBytes > 128 * MiB + 64 * 1024 ||
        !Number.isSafeInteger(additionalFiles) || additionalFiles < 0 || additionalFiles > 65)
      fail('UNSAFE', 'Invalid bounded public Discover headroom.');
    await optionsHeld();
    const currentDevices = new Map<string, DeviceProbe>();
    remember(currentDevices, '/', await lstat('/'), 'root-filesystem');
    for (const root of roots) { const info = await rootIdentity(root); if (info) remember(currentDevices, root.path, info, root.role); }
    checksSinceScan++; const fullScan = !measured || options.fullScan === true || additionalBytes > 0 || additionalFiles > 0 || checksSinceScan >= limits.rescanEveryChecks;
    if (fullScan) await scan();
    // Conservative per-file allocation and directory-growth allowance. Even
    // reused parts count as new; this helper never retires immutable history.
    const allocationMarginBytes = additionalBytes || additionalFiles ? (additionalFiles + 1) * 64 * 1024 : 0;
    const projection = { additionalBytes, allocationMarginBytes, additionalFiles,
      chargedBytes: measured!.usage.public.chargedBytes + additionalBytes + allocationMarginBytes,
      files: measured!.usage.public.files + additionalFiles };
    if (projection.chargedBytes > limits.publicBytes || projection.files > limits.publicFiles)
      fail('LIMIT', 'Public Discover history lacks bounded headroom; retain files for operator review.');
    for (const [key, value] of knownDevices) { const current = currentDevices.get(key); if (current) for (const role of value.roles) current.roles.add(role); else currentDevices.set(key, value); }
    const filesystems: RefreshBudgetSummary['filesystems'] = [];
    for (const [device, value] of currentDevices) {
      const before = await lstat(value.path);
      if (before.isSymbolicLink() || !same(before, value.identity) || String(before.dev) !== device)
        fail('DRIFT', 'A refresh capacity probe changed its filesystem identity.');
      const available = optionsAvailable ? await optionsAvailable(value.path, device) : await statfs(value.path, { bigint: true }).then(s => Number(s.bavail * s.bsize));
      const after = await lstat(value.path);
      if (after.isSymbolicLink() || !same(after, value.identity) || String(after.dev) !== device)
        fail('DRIFT', 'A refresh capacity probe changed during statfs.');
      if (!Number.isSafeInteger(available) || available < REFRESH_FREE_FLOOR + REFRESH_WORKSPACE_MARGIN)
        fail('SPACE', 'Refresh holds the fixed free-space floor and workspace margin on every filesystem.');
      filesystems.push({ device, availableBytes: available, requiredBytes: REFRESH_FREE_FLOOR + REFRESH_WORKSPACE_MARGIN, roles: [...value.roles].sort() });
    }
    for (const root of roots) await rootIdentity(root);
    await optionsHeld();
    return { version: 1 as const, checkedAt: new Date().toISOString(), measuredAt: measured!.measuredAt, fullScan, checksSinceScan,
      usage: structuredClone(measured!.usage), filesystems,
      ...(additionalBytes || additionalFiles ? { publicProjection: projection } : {}) };
  }
  const optionsHeld = async () => options.assertHeld?.(), optionsAvailable = options.availableBytes;
  const check = (checkOptions: RefreshBudgetCheckOptions = {}): Promise<RefreshBudgetSummary> => {
    const task = tail.then(() => runCheck(checkOptions)); tail = task.catch(() => {}); return task;
  };
  return { check, async query<T>(operation: () => Promise<T>): Promise<T> { await check(); return operation(); } };
}
