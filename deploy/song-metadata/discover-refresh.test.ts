import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDiscoverRefreshConfig, refreshDiscover, type DiscoverRefreshConfig } from './discover-refresh';
import type { CurrentPublicCatalog } from './discover-build';
import type { WikidataPublicRun } from './wikidata-catalog-run';
const linux = process.platform === 'linux';
const records = [{ youtubeId: 'abcdefghijk', title: 'Synthetic Song', artist: 'Synthetic Artist' }];
const body = { catalogRevision: '37', records };
const catalog: CurrentPublicCatalog = { version: 1, source: 'karaoke-nerds-public-projection', ...body,
  sourceDataSha256: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
const reviewed = { revision: '1', catalog: [], bindings: [], facts: [], popularity: [] };
const wd = { version: 1, source: 'wikidata', decision: 'candidate', licence: 'CC0-1.0', credits: [], supplementalArtistReferences: [] } as unknown as WikidataPublicRun;
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'discover-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config: DiscoverRefreshConfig = { version: 1, mode: 'stage', stateDirectory: join(root, 'state'),
    publicDirectory: join(root, 'public'), reviewedInputFile: join(root, 'reviewed.json') };
  await mkdir(config.stateDirectory, { mode: 0o700 }); await mkdir(config.publicDirectory, { mode: 0o755 });
  return config;
}
test('closed root-controlled configuration rejects paths and unexpected authority', () => {
  const config = { version: 1, mode: 'stage', stateDirectory: '/var/lib/private-state', publicDirectory: '/var/lib/discover', reviewedInputFile: '/etc/discover/reviewed.json' };
  assert.equal(parseDiscoverRefreshConfig(config).mode, 'stage');
  for (const value of [{ ...config, mode: 'automatic-retry' }, { ...config, publicDirectory: '../public' },
    { ...config, databasePassword: 'must-never-be-accepted' }, { ...config, stateDirectory: config.publicDirectory }])
    assert.throws(() => parseDiscoverRefreshConfig(value));
});
test('stage requires review and failed providers preserve served bytes without accumulating work', { skip: !linux }, async t => {
  const config = await fixture(t); let catalogReads = 0;
  const dependencies = { catalog: async () => { catalogReads++; return catalog; }, reviewed,
    wikidata: async () => wd, now: () => new Date('2026-12-29T00:00:00.000Z') };
  const result = await refreshDiscover(config, dependencies);
  assert.equal(result.outcome, 'staged');
  await assert.rejects(readFile(join(config.publicDirectory, 'discover-manifest-v1.json')), { code: 'ENOENT' });
  await assert.rejects(refreshDiscover(config, dependencies), /reconciliation/);
  assert.equal(catalogReads, 1);
  const config2 = { ...config, stateDirectory: join(config.stateDirectory, 'second') }; await mkdir(config2.stateDirectory, { mode: 0o700 });
  await assert.rejects(refreshDiscover(config2, { ...dependencies, wikidata: async () => { throw new Error('provider unavailable'); } }));
  assert.deepEqual(await readdir(join(config2.stateDirectory, 'work')), []);
});
test('confirmed publication catches up once, retains legacy, and cleans only its own transient workspace', { skip: !linux }, async t => {
  const config = { ...await fixture(t), mode: 'publish' as const };
  const legacy = Buffer.from(JSON.stringify({ version: 1, catalogRevision: '1', songs: [] }) + '\n');
  await writeFile(join(config.publicDirectory, 'discover-v1.json'), legacy);
  const dependencies = { catalog: async () => catalog, reviewed, wikidata: async () => wd,
    now: () => new Date('2026-12-29T00:00:00.000Z') };
  const published = await refreshDiscover(config, dependencies);
  assert.equal(published.outcome, 'published'); assert.equal(published.servedManifestSha256, published.candidateManifestSha256);
  const first = await readFile(join(config.publicDirectory, 'discover-manifest-v1.json'));
  const unchanged = await refreshDiscover(config, { ...dependencies, now: () => new Date('2026-12-30T00:00:00.000Z') });
  assert.equal(unchanged.outcome, 'unchanged'); assert.equal(unchanged.servedManifestSha256, published.servedManifestSha256);
  assert.notEqual(unchanged.candidateManifestSha256, unchanged.servedManifestSha256);
  assert.deepEqual(await readFile(join(config.publicDirectory, 'discover-manifest-v1.json')), first);
  assert.deepEqual(await readFile(join(config.publicDirectory, 'discover-v1.json')), legacy);
  assert.deepEqual(await readdir(join(config.stateDirectory, 'work')), []);
  await writeFile(join(config.stateDirectory, 'refresh-pending.json'), '{"version":1}\n');
  let called = false;
  await assert.rejects(refreshDiscover(config, { ...dependencies, catalog: async () => { called = true; return catalog; } }), /reconciliation/);
  assert.equal(called, false);
});
