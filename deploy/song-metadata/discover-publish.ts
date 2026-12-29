import { isOperatorEntrypoint } from './operator-entrypoint';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, link } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DISCOVER_MAX_BYTES, parseDiscoverSnapshot } from '../../src/domain/discover';
import { type ExportDiscoverSnapshot } from './discover-projection';
import { acquireKernelFileLock, KernelFileLockError } from './operator-file-lock';
import { createDiscoverPublication, DISCOVER_PART_MAX_BYTES, DISCOVER_PUBLICATION_MAX_BYTES,
  DISCOVER_PUBLICATION_MAX_PARTS, DISCOVER_PUBLICATION_MAX_RECORDS, type DiscoverManifest } from './discover-shards';

export const DISCOVER_MANIFEST_FILE = 'discover-manifest-v1.json';
const LEGACY_FILE = 'discover-v1.json';
const MANIFEST_MAX_BYTES = 64 * 1024;
const LOCK_FILE = '.discover-publish.flock';
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const ownUid = () => process.getuid?.() ?? 0;
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, fields: readonly string[]) => Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
type Publication = ReturnType<typeof createDiscoverPublication>;
type Root = { path: string; uid: number; dev: number; ino: number };
type SafeFile = { data: Buffer; sha256: string; dev: number; ino: number; size: number; mtimeMs: number; mode: number; uid: number };
export type ValidatedDiscoverBundle = { root: string; manifest: DiscoverManifest; manifestData: Buffer; manifestSha256: string; publication: Publication };
export class DiscoverPublishError extends Error {
  constructor(public readonly code: 'BUSY' | 'INVALID' | 'DRIFT' | 'UNCONFIRMED', message: string, public readonly receiptDirectory?: string) { super(message); }
}

function parseJson(data: Buffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
  catch { throw new DiscoverPublishError('INVALID', 'Invalid UTF-8 JSON in the Discover bundle.'); }
}
function validateManifest(value: unknown): DiscoverManifest {
  const fields = ['version', 'metadataRevision', 'catalogRevision', 'generatedAt', 'parts', 'coverage'];
  const coverageFields = ['songs', 'recordings', 'genres', 'styles', 'moods', 'unclassified'];
  if (!record(value) || !exact(value, fields) || value.version !== 1 || !hex(value.metadataRevision) ||
      typeof value.catalogRevision !== 'string' || !/^[1-9]\d{0,18}$/.test(value.catalogRevision) ||
      typeof value.generatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.generatedAt) ||
      !Number.isFinite(Date.parse(value.generatedAt)) || new Date(value.generatedAt).toISOString() !== value.generatedAt ||
      !Array.isArray(value.parts) || !value.parts.length || value.parts.length > DISCOVER_PUBLICATION_MAX_PARTS ||
      !record(value.coverage) || !exact(value.coverage, coverageFields) ||
      coverageFields.some(field => !integer((value.coverage as Record<string, unknown>)[field], 0, DISCOVER_PUBLICATION_MAX_RECORDS)) ||
      (value.coverage as Record<string, number>).songs < 1 || (value.coverage as Record<string, number>).recordings < 1)
    throw new DiscoverPublishError('INVALID', 'Invalid Discover manifest header or coverage.');
  const filenames = new Set<string>();
  let total = 0;
  for (const part of value.parts) {
    if (!record(part) || !exact(part, ['file', 'sha256', 'bytes']) || !hex(part.sha256) ||
        part.file !== 'discover-' + part.sha256 + '.json' || filenames.has(part.file as string) ||
        !integer(part.bytes, 1, DISCOVER_PART_MAX_BYTES)) throw new DiscoverPublishError('INVALID', 'Invalid Discover part reference.');
    filenames.add(part.file as string);
    total += part.bytes;
  }
  if (total > DISCOVER_PUBLICATION_MAX_BYTES) throw new DiscoverPublishError('INVALID', 'Discover parts exceed the combined byte limit.');
  return value as unknown as DiscoverManifest;
}

/** Rebuilds the authoritative canonical shards: this also rejects duplicate JSON keys, extra fields and data loss. */
export function validateDiscoverPublication(manifestData: Buffer, parts: ReadonlyMap<string, Buffer>): Publication {
  if (!manifestData.length || manifestData.length > MANIFEST_MAX_BYTES) throw new DiscoverPublishError('INVALID', 'Discover manifest exceeds the byte limit.');
  const manifest = validateManifest(parseJson(manifestData));
  if (parts.size !== manifest.parts.length) throw new DiscoverPublishError('INVALID', 'Discover bundle has unexpected or missing parts.');
  const full: ExportDiscoverSnapshot = { version: 1, catalogRevision: manifest.catalogRevision, songs: [] };
  for (const part of manifest.parts) {
    const data = parts.get(part.file);
    if (!data || data.length !== part.bytes || sha256(data) !== part.sha256) throw new DiscoverPublishError('INVALID', 'Discover part bytes or SHA-256 do not match.');
    const value = parseJson(data);
    if (!record(value) || Object.keys(value).some(key => !['version', 'catalogRevision', 'songs', 'artistReferences'].includes(key)) ||
        value.version !== 1 || value.catalogRevision !== manifest.catalogRevision || !parseDiscoverSnapshot(value) ||
        value.artistReferences !== undefined && !Array.isArray(value.artistReferences)) throw new DiscoverPublishError('INVALID', 'Invalid Discover v1 part.');
    full.songs.push(...value.songs as ExportDiscoverSnapshot['songs']);
    if (value.artistReferences) (full.artistReferences ??= []).push(...value.artistReferences as NonNullable<ExportDiscoverSnapshot['artistReferences']>);
  }
  let publication: Publication;
  try { publication = createDiscoverPublication(full, undefined, manifest.generatedAt); }
  catch { throw new DiscoverPublishError('INVALID', 'Discover metadata, evidence or aggregate coverage is invalid.'); }
  if (!jsonBytes(publication.manifest).equals(manifestData) || publication.parts.some(part => !parts.get(part.file)?.equals(part.data)))
    throw new DiscoverPublishError('INVALID', 'Discover manifest, metadata revision or canonical part layout drifted.');
  return publication;
}

async function maybeLstat(file: string) {
  try { return await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function safeRoot(path: string, uid = ownUid(), privateMode = false): Promise<Root> {
  if (!isAbsolute(path) || path !== resolve(path) || !integer(uid, 0, 0xffffffff)) throw new DiscoverPublishError('INVALID', 'Use a canonical absolute Discover directory.');
  let component: string = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    component = join(component, part);
    const info = await lstat(component);
    if (!info.isDirectory() || info.isSymbolicLink() || ![0, uid, ownUid()].includes(info.uid))
      throw new DiscoverPublishError('INVALID', 'Discover directory ancestors must be real trusted directories.');
    // A sticky shared temporary ancestor is safe; the final directory must be exclusively owner writable.
    if ((info.mode & 0o022) && !(component !== path && (info.mode & 0o1000)))
      throw new DiscoverPublishError('INVALID', 'Discover directory ancestry is writable by another principal.');
  }
  const info = await lstat(path);
  if (info.uid !== uid || privateMode && (info.mode & 0o077) || await realpath(path) !== path)
    throw new DiscoverPublishError('INVALID', 'Discover directory owner or private permissions do not match.');
  return { path, uid, dev: info.dev, ino: info.ino };
}
async function sameRoot(root: Root) {
  const now = await safeRoot(root.path, root.uid);
  if (now.dev !== root.dev || now.ino !== root.ino) throw new DiscoverPublishError('DRIFT', 'Discover directory identity changed.');
}
async function safeRead(root: Root, name: string, max: number, optional = false): Promise<SafeFile | null> {
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new DiscoverPublishError('INVALID', 'Invalid fixed Discover filename.');
  await sameRoot(root);
  const file = join(root.path, name);
  const before = await maybeLstat(file);
  if (!before && optional) return null;
  if (!before || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 1 || before.size > max ||
      (before.mode & 0o022) || ![root.uid, 0].includes(before.uid)) throw new DiscoverPublishError('INVALID', 'Unsafe Discover input file.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new DiscoverPublishError('DRIFT', 'Discover input identity changed.');
    const bounded = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bounded.length) {
      const { bytesRead } = await handle.read(bounded, length, bounded.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const data = bounded.subarray(0, length);
    const after = await handle.stat();
    const pathAfter = await lstat(file);
    if (data.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        pathAfter.dev !== before.dev || pathAfter.ino !== before.ino || pathAfter.isSymbolicLink())
      throw new DiscoverPublishError('DRIFT', 'Discover input changed during reading.');
    return { data, sha256: sha256(data), dev: before.dev, ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, mode: before.mode & 0o777, uid: before.uid };
  } finally { await handle.close(); }
}
async function syncRoot(root: Root) {
  await sameRoot(root);
  const handle = await open(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.dev !== root.dev || info.ino !== root.ino) throw new DiscoverPublishError('DRIFT', 'Discover directory identity changed.');
    await handle.sync();
  } finally { await handle.close(); }
}
async function newFile(root: Root, name: string, data: Buffer, mode = 0o600) {
  await sameRoot(root);
  const handle = await open(join(root.path, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(data); await handle.chmod(mode); await handle.sync(); }
  finally { await handle.close(); }
}

export async function validateDiscoverBundle(bundleRoot: string, options: { expectedOwnerUid?: number; allowUnreferencedFiles?: boolean } = {}): Promise<ValidatedDiscoverBundle> {
  const root = await safeRoot(bundleRoot, options.expectedOwnerUid);
  const manifest = (await safeRead(root, DISCOVER_MANIFEST_FILE, MANIFEST_MAX_BYTES))!;
  const parsed = validateManifest(parseJson(manifest.data));
  if (!options.allowUnreferencedFiles) {
    const allowed = new Set([DISCOVER_MANIFEST_FILE, ...parsed.parts.map(part => part.file)]);
    if ((await readdir(root.path)).some(name => !allowed.has(name))) throw new DiscoverPublishError('INVALID', 'Discover bundle has unexpected files.');
  }
  const parts = new Map<string, Buffer>();
  for (const part of parsed.parts) parts.set(part.file, (await safeRead(root, part.file, DISCOVER_PART_MAX_BYTES))!.data);
  const publication = validateDiscoverPublication(manifest.data, parts);
  return { root: root.path, manifest: publication.manifest, manifestData: manifest.data, manifestSha256: manifest.sha256, publication };
}

/** Creates only a new private candidate directory. It never targets a served root or replaces an existing file. */
export async function stageDiscoverPublication(bundleRoot: string, publication: Publication): Promise<ValidatedDiscoverBundle> {
  const data = jsonBytes(publication.manifest);
  const canonical = validateDiscoverPublication(data, new Map(publication.parts.map(part => [part.file, part.data])));
  if (!isAbsolute(bundleRoot) || bundleRoot !== resolve(bundleRoot)) throw new DiscoverPublishError('INVALID', 'Use an absolute candidate directory.');
  await safeRoot(dirname(bundleRoot));
  await mkdir(bundleRoot, { mode: 0o700 });
  const root = await safeRoot(bundleRoot, ownUid(), true);
  for (const part of canonical.parts) await newFile(root, part.file, part.data);
  await newFile(root, DISCOVER_MANIFEST_FILE, data);
  await syncRoot(root);
  return validateDiscoverBundle(bundleRoot);
}

async function assertCurrent(root: Root, expected: string | null, legacy: SafeFile | null) {
  const manifest = await safeRead(root, DISCOVER_MANIFEST_FILE, MANIFEST_MAX_BYTES, true);
  const oldLegacy = await safeRead(root, LEGACY_FILE, DISCOVER_MAX_BYTES, true);
  if ((manifest?.sha256 ?? null) !== expected || (oldLegacy?.sha256 ?? null) !== (legacy?.sha256 ?? null) ||
      legacy && (oldLegacy?.dev !== legacy.dev || oldLegacy.ino !== legacy.ino)) throw new DiscoverPublishError('DRIFT', 'Installed Discover manifest or legacy file changed.');
}

/** No age-based recovery: incomplete publication evidence requires a root-owned, hash-bound reconciliation. */
export async function assertDiscoverReceiptsReconciled(receiptDirectory: string, options: { outputRoot?: string; expectedOwnerUid?: number } = {}) {
  const uid = options.expectedOwnerUid ?? ownUid();
  if (!integer(uid, 0, 0xffffffff)) throw new DiscoverPublishError('INVALID', 'Invalid Discover receipt owner UID.');
  const root = await safeRoot(receiptDirectory, uid, true);
  const names = await readdir(root.path);
  if (names.length > 10000) throw new DiscoverPublishError('UNCONFIRMED', 'The private Discover receipt index requires operator review.');
  function hold(path: string): never { throw new DiscoverPublishError('UNCONFIRMED', 'An incomplete Discover publication receipt requires root reconciliation.', path); }
  for (const name of names) {
    const path = join(root.path, name);
    if (!/^discover-\d{8}T\d{9}Z-[a-f0-9]{12}-[a-f0-9]{8}$/.test(name)) hold(path);
    const receipt = await safeRoot(path, uid, true);
    const files = await readdir(path);
    const allowed = ['intent.json', 'prior-manifest.json', 'prior-legacy-v1.json', 'outcome.json', 'failure.json', 'reconciliation.json'];
    if (files.some(file => !allowed.includes(file))) hold(path);
    const intentFile = await safeRead(receipt, 'intent.json', MANIFEST_MAX_BYTES, true);
    if (!intentFile) hold(path);
    const intent = parseJson(intentFile.data);
    if (!record(intent) || !exact(intent, ['version', 'createdAt', 'outputRoot', 'expectedManifestSha256', 'candidateManifestSha256', 'legacySha256', 'parts']) ||
        intent.version !== 1 || typeof intent.outputRoot !== 'string' || !isAbsolute(intent.outputRoot) || intent.outputRoot !== resolve(intent.outputRoot) ||
        options.outputRoot !== undefined && intent.outputRoot !== options.outputRoot ||
        !(intent.expectedManifestSha256 === null || hex(intent.expectedManifestSha256)) || !hex(intent.candidateManifestSha256) ||
        !(intent.legacySha256 === null || hex(intent.legacySha256))) hold(path);
    try {
      validateManifest({ version: 1, metadataRevision: '0'.repeat(64), catalogRevision: '1', generatedAt: intent.createdAt,
        parts: intent.parts, coverage: { songs: 1, recordings: 1, genres: 0, styles: 0, moods: 0, unclassified: 1 } });
    } catch { hold(path); }
    const prior = await safeRead(receipt, 'prior-manifest.json', MANIFEST_MAX_BYTES, true);
    const legacy = await safeRead(receipt, 'prior-legacy-v1.json', DISCOVER_MAX_BYTES, true);
    if ((prior?.sha256 ?? null) !== intent.expectedManifestSha256 || (legacy?.sha256 ?? null) !== intent.legacySha256) hold(path);
    const reconciliationFile = await safeRead(receipt, 'reconciliation.json', 4096, true);
    if (reconciliationFile) {
      const reconciled = parseJson(reconciliationFile.data);
      if (reconciliationFile.uid !== 0 || !record(reconciled) ||
          !exact(reconciled, ['version', 'resolution', 'intentSha256', 'observedManifestSha256', 'reconciledAt']) || reconciled.version !== 1 ||
          !['published', 'not-promoted'].includes(reconciled.resolution as string) || reconciled.intentSha256 !== intentFile.sha256 ||
          reconciled.observedManifestSha256 !== (reconciled.resolution === 'published' ? intent.candidateManifestSha256 : intent.expectedManifestSha256) ||
          typeof reconciled.reconciledAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(reconciled.reconciledAt) ||
          !Number.isFinite(Date.parse(reconciled.reconciledAt)) || new Date(reconciled.reconciledAt).toISOString() !== reconciled.reconciledAt) hold(path);
      continue;
    }
    const failureFile = await safeRead(receipt, 'failure.json', 4096, true);
    const outcomeFile = await safeRead(receipt, 'outcome.json', MANIFEST_MAX_BYTES, true);
    if (failureFile) {
      const failed = parseJson(failureFile.data);
      if (!record(failed) || !exact(failed, ['version', 'state', 'candidateManifestSha256', 'code']) || failed.version !== 1 ||
          failed.state !== 'not-promoted' || failed.candidateManifestSha256 !== intent.candidateManifestSha256 ||
          !['BUSY', 'INVALID', 'DRIFT', 'UNCONFIRMED', 'IO'].includes(failed.code as string) || outcomeFile) hold(path);
      continue;
    }
    if (!outcomeFile) hold(path);
    const outcome = parseJson(outcomeFile.data);
    if (!record(outcome) || !exact(outcome, ['version', 'state', 'manifestSha256', 'metadataRevision', 'catalogRevision', 'legacyPreserved', 'legacySha256', 'parts', 'receiptDirectory']) ||
        outcome.version !== 1 || !['published', 'unchanged'].includes(outcome.state as string) || outcome.manifestSha256 !== intent.candidateManifestSha256 ||
        !hex(outcome.metadataRevision) || typeof outcome.catalogRevision !== 'string' || !/^[1-9]\d{0,18}$/.test(outcome.catalogRevision) ||
        outcome.legacyPreserved !== true || outcome.legacySha256 !== intent.legacySha256 ||
        !integer(outcome.parts, 1, DISCOVER_PUBLICATION_MAX_PARTS) || outcome.receiptDirectory !== receipt.path) hold(path);
  }
  return { checked: names.length };
}

export async function promoteDiscoverBundle(options: {
  bundleRoot: string; outputRoot: string; receiptDirectory: string;
  expectedManifestSha256: string | null; expectedCandidateManifestSha256: string; expectedOwnerUid?: number;
}) {
  if (!(options.expectedManifestSha256 === null || hex(options.expectedManifestSha256)) || !hex(options.expectedCandidateManifestSha256))
    throw new DiscoverPublishError('INVALID', 'Pin both current and candidate Discover manifest hashes.');
  const bundle = await validateDiscoverBundle(options.bundleRoot);
  if (bundle.manifestSha256 !== options.expectedCandidateManifestSha256) throw new DiscoverPublishError('DRIFT', 'The candidate Discover manifest changed.');
  const root = await safeRoot(options.outputRoot, options.expectedOwnerUid);
  const receiptRoot = await safeRoot(options.receiptDirectory, ownUid(), true);
  const within = (parent: string, child: string) => { const path = relative(parent, child); return !path || path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path); };
  if (within(root.path, receiptRoot.path) || within(root.path, bundle.root) || within(bundle.root, root.path) || within(bundle.root, receiptRoot.path))
    throw new DiscoverPublishError('INVALID', 'Keep candidate and private receipt directories outside the public Discover root.');
  const lock = await acquireKernelFileLock(join(root.path, LOCK_FILE), { expectedOwnerUid: root.uid }).catch(error => {
    if (error instanceof KernelFileLockError) throw new DiscoverPublishError(error.code === 'BUSY' ? 'BUSY' : error.code === 'DRIFT' ? 'DRIFT' : 'INVALID', error.message);
    throw error;
  });
  let receipt: Root | undefined;
  let commitAttempted = false;
  const temporary = new Set<string>();
  try {
    await assertDiscoverReceiptsReconciled(receiptRoot.path, { outputRoot: root.path });
    const prior = await safeRead(root, DISCOVER_MANIFEST_FILE, MANIFEST_MAX_BYTES, true);
    const legacy = await safeRead(root, LEGACY_FILE, DISCOVER_MAX_BYTES, true);
    if ((prior?.sha256 ?? null) !== options.expectedManifestSha256) throw new DiscoverPublishError('DRIFT', 'Installed Discover manifest no longer matches the expected hash.');
    if (prior) await validateDiscoverBundle(root.path, { expectedOwnerUid: root.uid, allowUnreferencedFiles: true });
    if (legacy && !parseDiscoverSnapshot(parseJson(legacy.data))) throw new DiscoverPublishError('INVALID', 'The installed legacy Discover snapshot is invalid.');
    const name = 'discover-' + new Date().toISOString().replace(/[-:.]/g, '') + '-' + bundle.manifestSha256.slice(0, 12) + '-' + randomBytes(4).toString('hex');
    await mkdir(join(receiptRoot.path, name), { mode: 0o700 });
    receipt = await safeRoot(join(receiptRoot.path, name), ownUid(), true);
    if (prior) await newFile(receipt, 'prior-manifest.json', prior.data);
    if (legacy) await newFile(receipt, 'prior-legacy-v1.json', legacy.data);
    await newFile(receipt, 'intent.json', jsonBytes({ version: 1, createdAt: new Date().toISOString(), outputRoot: root.path,
      expectedManifestSha256: options.expectedManifestSha256, candidateManifestSha256: bundle.manifestSha256,
      legacySha256: legacy?.sha256 ?? null, parts: bundle.manifest.parts }));
    await syncRoot(receipt);
    await syncRoot(receiptRoot);
    for (const part of bundle.publication.parts) {
      await lock.assertHeld();
      const installed = await safeRead(root, part.file, DISCOVER_PART_MAX_BYTES, true);
      if (installed) {
        if (installed.sha256 !== part.sha256 || !installed.data.equals(part.data)) throw new DiscoverPublishError('DRIFT', 'An immutable Discover part has conflicting bytes.');
        continue;
      }
      const temp = '.discover-part-' + randomBytes(16).toString('hex') + '.tmp';
      temporary.add(temp);
      await newFile(root, temp, part.data, 0o444);
      await link(join(root.path, temp), join(root.path, part.file));
      await unlink(join(root.path, temp));
      temporary.delete(temp);
    }
    await syncRoot(root);
    const freshBundle = await validateDiscoverBundle(bundle.root);
    if (freshBundle.manifestSha256 !== bundle.manifestSha256) throw new DiscoverPublishError('DRIFT', 'The staged Discover bundle changed before promotion.');
    await lock.assertHeld();
    await assertCurrent(root, options.expectedManifestSha256, legacy);
    for (const part of bundle.manifest.parts) {
      const installed = (await safeRead(root, part.file, DISCOVER_PART_MAX_BYTES))!;
      if (installed.sha256 !== part.sha256) throw new DiscoverPublishError('DRIFT', 'An installed Discover part changed before promotion.');
    }
    if (prior?.sha256 !== bundle.manifestSha256) {
      const temp = '.discover-manifest-' + randomBytes(16).toString('hex') + '.tmp';
      temporary.add(temp);
      await newFile(root, temp, bundle.manifestData, 0o444);
      await assertCurrent(root, options.expectedManifestSha256, legacy);
      await lock.assertHeld();
      commitAttempted = true;
      await rename(join(root.path, temp), join(root.path, DISCOVER_MANIFEST_FILE));
      temporary.delete(temp);
      await syncRoot(root);
    }
    await assertCurrent(root, bundle.manifestSha256, legacy);
    const outcome = { version: 1, state: prior?.sha256 === bundle.manifestSha256 ? 'unchanged' : 'published',
      manifestSha256: bundle.manifestSha256, metadataRevision: bundle.manifest.metadataRevision, catalogRevision: bundle.manifest.catalogRevision,
      legacyPreserved: true, legacySha256: legacy?.sha256 ?? null, parts: bundle.manifest.parts.length, receiptDirectory: receipt.path };
    await newFile(receipt, 'outcome.json', jsonBytes(outcome));
    await syncRoot(receipt);
    return outcome;
  } catch (error) {
    if (receipt) {
      try { await newFile(receipt, 'failure.json', jsonBytes({ version: 1, state: commitAttempted ? 'unconfirmed' : 'not-promoted',
        candidateManifestSha256: bundle.manifestSha256, code: error instanceof DiscoverPublishError ? error.code : 'IO' })); await syncRoot(receipt); } catch { /* Keep original outcome and private intent; never rollback or retry a mutation. */ }
    }
    if (commitAttempted) throw new DiscoverPublishError('UNCONFIRMED', 'Discover manifest promotion may have completed; reconcile the installed hash before any further action.', receipt?.path);
    throw error;
  } finally {
    for (const name of temporary) { try { await unlink(join(root.path, name)); } catch { /* Only this invocation's known temporary files are eligible for cleanup. */ } }
    await lock.close();
  }
}

async function main() {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'verify' && args.length === 1) {
    const bundle = await validateDiscoverBundle(args[0]);
    console.log(JSON.stringify({ manifestSha256: bundle.manifestSha256, metadataRevision: bundle.manifest.metadataRevision,
      catalogRevision: bundle.manifest.catalogRevision, coverage: bundle.manifest.coverage, parts: bundle.manifest.parts.length }));
  } else if (operation === 'promote' && (args.length === 5 || args.length === 6)) {
    const [bundleRoot, outputRoot, receiptDirectory, current, expectedCandidateManifestSha256, owner] = args;
    if (owner !== undefined && !/^(0|[1-9]\d*)$/.test(owner)) throw new Error('Invalid expected owner UID.');
    console.log(JSON.stringify(await promoteDiscoverBundle({ bundleRoot, outputRoot, receiptDirectory,
      expectedManifestSha256: current === 'absent' ? null : current, expectedCandidateManifestSha256,
      ...(owner !== undefined ? { expectedOwnerUid: Number(owner) } : {}) })));
  } else throw new Error('Use verify BUNDLE_ROOT or promote BUNDLE_ROOT OUTPUT_ROOT PRIVATE_RECEIPT_DIR CURRENT_SHA_OR_absent CANDIDATE_SHA [OWNER_UID].');
}
if (isOperatorEntrypoint(import.meta.url, 'discover-publish'))
  main().catch(error => { console.error(error instanceof DiscoverPublishError ? error.message : 'Discover publication failed. Inspect the private candidate and receipt.'); process.exitCode = 1; });
