import { isOperatorEntrypoint } from './operator-entrypoint';
/** Bounded hourly catch-up. All provider inputs/outputs are public metadata, never host libraries. */
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { readCatalogReaderToken, readCurrentCatalog } from './catalog-source';
import { assertPerpetualDiscoverFacts, buildEnrichedDiscover, type CurrentPublicCatalog } from './discover-build';
import { assertDiscoverReceiptsReconciled, DISCOVER_MANIFEST_FILE, promoteDiscoverBundle, stageDiscoverPublication, validateDiscoverBundle } from './discover-publish';
import type { DiscoverProjectionInput } from './discover-projection';
import type { DiscogsBulkResult } from './discogs-bulk';
import { runPublicWikidataCatalog, type WikidataPublicRun } from './wikidata-catalog-run';
import { withKernelFileLock } from './operator-file-lock';
import { createAcousticBrainzClient, runPublicAcousticBrainzCatalog, type AcousticQueryClient } from './acousticbrainz-catalog';
import { createWikidataQueryClient, type WikidataQueryClient } from './wikidata-catalog';
import { createRefreshBudget } from './refresh-budget';
import { assertNoUnobservedDiscoverRegression } from './discover-regression';

export type DiscoverRefreshConfig = { version: 1; mode: 'stage' | 'publish'; stateDirectory: string; publicDirectory: string;
  reviewedInputFile: string; discogsEvidenceFile?: string; acousticEvidenceFile?: string;
  musicBrainzFile?: string; musicBrainzSha256?: string };
type Acoustic = NonNullable<Parameters<typeof buildEnrichedDiscover>[0]['acousticbrainz']>;
const SHA = /^[a-f0-9]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function absolute(value: unknown): value is string { return typeof value === 'string' && isAbsolute(value) && value === resolve(value) && !/[\p{Cc}\p{Cs}]/u.test(value); }
export function parseDiscoverRefreshConfig(value: unknown): DiscoverRefreshConfig {
  if (!object(value) || Object.keys(value).some(key => !['version', 'mode', 'stateDirectory', 'publicDirectory', 'reviewedInputFile', 'discogsEvidenceFile', 'acousticEvidenceFile', 'musicBrainzFile', 'musicBrainzSha256'].includes(key)) ||
      value.version !== 1 || !['stage', 'publish'].includes(String(value.mode)) ||
      ![value.stateDirectory, value.publicDirectory, value.reviewedInputFile].every(absolute) ||
      ['discogsEvidenceFile', 'acousticEvidenceFile', 'musicBrainzFile'].some(key => value[key] !== undefined && !absolute(value[key])) ||
      (value.musicBrainzFile !== undefined) !== (value.musicBrainzSha256 !== undefined) ||
      value.musicBrainzSha256 !== undefined && !SHA.test(String(value.musicBrainzSha256)) ||
      value.musicBrainzFile !== undefined && value.acousticEvidenceFile !== undefined ||
      value.stateDirectory === value.publicDirectory || !String(value.reviewedInputFile).startsWith('/')) throw new Error('Invalid fixed Discover refresh configuration.');
  return value as DiscoverRefreshConfig;
}
async function boundedBytes(file: string, maximum: number, rootOwned = false): Promise<Buffer> {
  if (!absolute(file) || await realpath(file) !== file) throw new Error('Use a canonical metadata input file.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maximum ||
        rootOwned && (before.uid !== 0 || (before.mode & 0o027) !== 0)) throw new Error('Unsafe bounded metadata input.');
    const bytes = Buffer.alloc(before.size + 1); let size = 0;
    while (size < bytes.length) { const read = await handle.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
    const after = await handle.stat(), named = await lstat(file);
    if (size !== before.size || named.isSymbolicLink() || after.ino !== named.ino || after.dev !== named.dev || after.nlink !== 1 ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('Metadata input changed while reading.');
    return bytes.subarray(0, size);
  } finally { await handle.close(); }
}
async function boundedJSON(file: string, maximum: number, rootOwned = false): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBytes(file, maximum, rootOwned)));
}
/** Main pins the complete root-controlled config before reading its inputs, then rechecks it under the job lock. */
export async function pinDiscoverRefreshConfiguration(file: string) {
  const bytes = await boundedBytes(file, 8192, true);
  const config = parseDiscoverRefreshConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  return { config, async assertCurrent() {
    if (!(await boundedBytes(file, 8192, true)).equals(bytes)) throw new Error('Discover configuration changed before job admission.');
  } };
}
/** Metadata only: an uncertain root intake must never be silently consumed by the next hourly job. */
export async function assertDiscogsIntakeReconciled(stateDirectory = '/var/lib/tpv-discogs-extract') {
  if (!absolute(stateDirectory)) throw new Error('Invalid fixed Discogs intake state.');
  let component = '/';
  for (const part of stateDirectory.split('/').filter(Boolean)) {
    component = join(component, part);
    let info;
    try { info = await lstat(component); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || info.mode & 0o022 ||
        component === stateDirectory && (info.mode & 0o777) !== 0o711) throw new Error('Unsafe fixed Discogs intake state.');
  }
  const before = await lstat(stateDirectory);
  for (const marker of ['intake-pending.json', 'intake-closed.json']) {
    try { await lstat(join(stateDirectory, marker)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    throw new Error('Discogs intake requires root reconciliation before the next refresh.');
  }
  const after = await lstat(stateDirectory);
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode || before.uid !== after.uid ||
      before.gid !== after.gid || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
    throw new Error('Discogs intake state changed before job admission.');
}
async function privateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('Unsafe refresh state directory.');
}
async function durableNewJSON(file: string, value: unknown) {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); } finally { await handle.close(); }
  const directory = await open(resolve(file, '..'), constants.O_RDONLY | constants.O_DIRECTORY);
  try { await directory.sync(); } finally { await directory.close(); }
}
async function absent(file: string) {
  try { await lstat(file); throw new Error('An earlier refresh requires operator reconciliation.'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** A failed provider or validation never changes the installed manifest. No partial publication. */
export async function refreshDiscover(config: DiscoverRefreshConfig, dependencies: {
  catalog: () => Promise<CurrentPublicCatalog>; reviewed: DiscoverProjectionInput;
  wikidata?: (options: Parameters<typeof runPublicWikidataCatalog>[0]) => Promise<WikidataPublicRun>;
  wikidataClient?: WikidataQueryClient;
  acoustic?: typeof runPublicAcousticBrainzCatalog;
  acousticClient?: AcousticQueryClient;
  configurationGuard?: () => Promise<void>;
  intakeGuard?: () => Promise<void>;
  discogs?: DiscogsBulkResult; acousticbrainz?: Acoustic; now?: () => Date;
  progress?: (counts: Record<string, unknown>) => void;
}) {
  parseDiscoverRefreshConfig(config);
  assertPerpetualDiscoverFacts(dependencies.reviewed);
  const state = await realpath(config.stateDirectory), stateInfo = await lstat(state);
  if (state !== config.stateDirectory || !stateInfo.isDirectory() || stateInfo.uid !== process.getuid?.() || stateInfo.mode & 0o077)
    throw new Error('Refresh state requires an owned private canonical directory.');
  return withKernelFileLock(join(state, 'refresh.flock'), async lease => {
  await dependencies.configurationGuard?.();
  await dependencies.intakeGuard?.();
  const pendingFile = join(state, 'refresh-pending.json'), stagedFile = join(state, 'staged-hold.json');
  await absent(pendingFile); await absent(stagedFile);
  const budget = createRefreshBudget({ stateDirectory: state, publicDirectory: config.publicDirectory, assertHeld: lease.assertHeld });
  await budget.check({ fullScan: true });
  const work = join(state, 'work'), receipts = join(state, 'receipts'), promotionReceipts = join(state, 'promotion-receipts');
  for (const path of [work, receipts, promotionReceipts]) {
    try { await privateDirectory(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error('Unsafe existing refresh state.'); }
  }
  await assertDiscoverReceiptsReconciled(promotionReceipts);
  if ((await readdir(work)).length) throw new Error('An interrupted private workspace requires operator reconciliation.');
  const run = await mkdtemp(join(work, 'run-'));
  let preserveRun = false;
  try {
  const catalog = await dependencies.catalog();
  await budget.check();
  const inputFile = join(run, 'public-catalog.json');
  await writeFile(inputFile, JSON.stringify(catalog) + '\n', { flag: 'wx', mode: 0o600 });
  const wdProvider = dependencies.wikidataClient ?? (dependencies.wikidata ? undefined : createWikidataQueryClient({ cacheDirectory: join(state, 'wikidata-cache') }));
  const wikidata = await (dependencies.wikidata ?? runPublicWikidataCatalog)({ inputFile,
    cacheDirectory: join(state, 'wikidata-cache'), outputFile: join(run, 'wikidata.json'), directSongs: false,
    ...(wdProvider ? { client: { query: (query: string) => budget.query(() => wdProvider.query(query)),
      ...(wdProvider.lookup ? { lookup: (query: string) => budget.query(() => wdProvider.lookup!(query)) } : {}),
      ...(wdProvider.artistObservations ? { artistObservations: (artists: readonly string[]) => budget.query(() => wdProvider.artistObservations!(artists)) } : {}),
      ...(wdProvider.rememberArtists ? { rememberArtists: (artists: readonly string[], result: Awaited<ReturnType<WikidataQueryClient['query']>>) =>
        budget.query(() => wdProvider.rememberArtists!(artists, result)) } : {}),
    } } : {}),
    onProgress: counts => dependencies.progress?.({ provider: 'wikidata', ...counts }) });
  if ('providerCoverage' in wikidata && wikidata.providerCoverage?.mode === 'partial' &&
      !Array.isArray(wikidata.unobservedArtistKeys)) throw new Error('Partial artist observations lack an explicit unobserved scope.');
  await budget.check({ fullScan: true });
  const abProvider = dependencies.acousticClient ?? (config.musicBrainzFile && !dependencies.acoustic ? createAcousticBrainzClient({ cacheDirectory: join(state, 'acousticbrainz-cache') }) : undefined);
  const acousticbrainz = config.musicBrainzFile ? await (dependencies.acoustic ?? runPublicAcousticBrainzCatalog)({ inputFile,
    musicBrainzFile: config.musicBrainzFile, musicBrainzSha256: config.musicBrainzSha256!,
    cacheDirectory: join(state, 'acousticbrainz-cache'), outputFile: join(run, 'acousticbrainz.json'),
    ...(abProvider ? { client: { query: (ids: readonly string[]) => budget.query(() => abProvider.query(ids)),
      ...(abProvider.lookup ? { lookup: (ids: readonly string[]) => budget.query(() => abProvider.lookup!(ids)) } : {}),
    } } : {}),
    onProgress: counts => dependencies.progress?.({ provider: 'acousticbrainz', ...counts }) }) : dependencies.acousticbrainz;
  if (acousticbrainz && 'providerCoverage' in acousticbrainz &&
      (acousticbrainz.providerCoverage as { mode?: string } | undefined)?.mode === 'partial' &&
      !('unobservedRecordings' in acousticbrainz && Array.isArray(acousticbrainz.unobservedRecordings)))
    throw new Error('Partial mood observations lack an explicit unobserved scope.');
  await budget.check({ fullScan: true });
  const publication = buildEnrichedDiscover({ catalog, reviewed: dependencies.reviewed,
    generatedAt: (dependencies.now?.() ?? new Date()).toISOString(), wikidata,
    discogs: dependencies.discogs, acousticbrainz,
    artistReferences: wikidata.supplementalArtistReferences });
  const required = 5 * 1024 ** 3 + 2 * publication.parts.reduce((sum, part) => sum + part.bytes, 0) + 64 * 1024 * 1024;
  for (const path of new Set([state, config.publicDirectory])) {
    const available = await statfs(path);
    if (available.bavail * available.bsize < required) throw new Error('Discover refresh holds the existing 5 GiB free-space reserve.');
  }
  const candidate = await stageDiscoverPublication(join(run, 'bundle'), publication);
  await budget.check({ fullScan: true });
  let currentHash: string | null = null, currentMetadata: string | undefined;
  try {
    await lstat(join(config.publicDirectory, DISCOVER_MANIFEST_FILE));
    const current = await validateDiscoverBundle(config.publicDirectory, { allowUnreferencedFiles: true });
    currentHash = current.manifestSha256; currentMetadata = current.manifest.metadataRevision;
    assertNoUnobservedDiscoverRegression(current.publication.parts.map(part => part.snapshot), publication.parts.map(part => part.snapshot), {
      artistKeys: 'unobservedArtistKeys' in wikidata ? wikidata.unobservedArtistKeys as string[] : [],
      recordings: acousticbrainz && 'unobservedRecordings' in acousticbrainz ? acousticbrainz.unobservedRecordings as { creditKey: string; mbid: string }[] : [],
    });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const unchanged = currentMetadata === candidate.manifest.metadataRevision;
  let result;
  if (config.mode === 'publish' && !unchanged) {
    await lease.assertHeld();
    await budget.check({ fullScan: true, additionalPublicBytes: publication.parts.reduce((sum, part) => sum + part.bytes, 0) + 65536,
      additionalPublicFiles: publication.parts.length + 1 });
    // Survives process death. No clock/age can clear an uncertain filesystem mutation.
    preserveRun = true;
    await durableNewJSON(pendingFile, { version: 1, currentHash, candidateHash: candidate.manifestSha256, bundleRoot: candidate.root });
    result = await promoteDiscoverBundle({ bundleRoot: candidate.root, outputRoot: config.publicDirectory,
      receiptDirectory: promotionReceipts, expectedManifestSha256: currentHash, expectedCandidateManifestSha256: candidate.manifestSha256 });
  }
  const receipt = { version: 1, mode: config.mode, outcome: unchanged ? 'unchanged' : config.mode === 'publish' ? 'published' : 'staged',
    catalogRevision: catalog.catalogRevision, metadataRevision: candidate.manifest.metadataRevision,
    candidateManifestSha256: candidate.manifestSha256,
    servedManifestSha256: config.mode === 'publish' && !unchanged ? candidate.manifestSha256 : currentHash,
    coverage: candidate.manifest.coverage, classifications: publication.classifications,
    parts: candidate.manifest.parts.length, bytes: candidate.manifest.parts.reduce((sum, part) => sum + part.bytes, 0),
    ...(result ? { promotion: result } : {}) };
  await durableNewJSON(join(receipts, basename(run) + '.json'), receipt);
  if (config.mode === 'stage') {
    preserveRun = true;
    await durableNewJSON(stagedFile, { version: 1, candidateHash: candidate.manifestSha256, bundleRoot: candidate.root });
  }
  else {
    if (result) {
      await unlink(pendingFile);
      const directory = await open(state, constants.O_RDONLY | constants.O_DIRECTORY);
      try { await directory.sync(); } finally { await directory.close(); }
    }
    preserveRun = false;
  }
  dependencies.progress?.(receipt);
  return { ...receipt, ...(config.mode === 'stage' ? { bundleRoot: candidate.root } : {}) };
  } finally {
    // Only this invocation's newly-created workspace; never a prior/uncertain run, cache or receipt.
    if (!preserveRun) await rm(run, { recursive: true, force: true });
  }
  });
}

async function main() {
  const [configFile] = process.argv.slice(2);
  if (process.argv.length !== 3 || !absolute(configFile)) throw new Error('Provide one absolute root-controlled configuration file.');
  const pinnedConfig = await pinDiscoverRefreshConfiguration(configFile), config = pinnedConfig.config;
  const credentialRoot = process.env.CREDENTIALS_DIRECTORY;
  if (!credentialRoot || !absolute(credentialRoot)) throw new Error('The fixed systemd catalog-reader credential is unavailable.');
  const token = await readCatalogReaderToken(join(credentialRoot, 'catalog-reader-token'));
  const reviewed = await boundedJSON(config.reviewedInputFile, 64 * 1024 * 1024, true) as DiscoverProjectionInput;
  const discogs = config.discogsEvidenceFile ? await boundedJSON(config.discogsEvidenceFile, 128 * 1024 * 1024, true) as DiscogsBulkResult : undefined;
  const acousticbrainz = config.acousticEvidenceFile ? await boundedJSON(config.acousticEvidenceFile, 128 * 1024 * 1024, true) as Acoustic : undefined;
  const result = await refreshDiscover(config, { catalog: () => readCurrentCatalog(token), reviewed, discogs, acousticbrainz,
    configurationGuard: pinnedConfig.assertCurrent,
    intakeGuard: () => assertDiscogsIntakeReconciled(),
    progress: counts => console.log(JSON.stringify(counts)) });
  console.log(JSON.stringify(result));
}
if (isOperatorEntrypoint(import.meta.url, 'discover-refresh')) void main().catch(() => {
  console.error(JSON.stringify({ version: 1, outcome: 'held', code: 'DISCOVER_REFRESH_FAILED', publicManifest: 'unchanged-or-reconcile-private-receipt' }));
  process.exitCode = 1;
});
