import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { isOperatorEntrypoint } from './operator-entrypoint';

test('direct source and ESM names match while imported bundled CLI names stay inert', () => {
  const argument = resolve('fixture/discover-refresh.mjs'), url = pathToFileURL(argument).href;
  assert.equal(isOperatorEntrypoint(url, 'discover-refresh', argument), true);
  assert.equal(isOperatorEntrypoint(url, 'catalog-source', argument), false);
  assert.equal(isOperatorEntrypoint(url, 'discover-refresh', resolve('different/discover-refresh.mjs')), false);
});
test('real bundled refresh executes only its own bounded entrypoint, with no database or child CLI', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'discover-bundle-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, 'discover-refresh.mjs');
  const result = await build({ entryPoints: [resolve('deploy/song-metadata/discover-refresh.ts')], outfile,
    bundle: true, platform: 'node', format: 'esm', metafile: true, logLevel: 'silent' });
  assert.equal(Object.keys(result.metafile!.inputs).some(path => /mysql|account-store|public-profile-safety/.test(path)), false);
  const child = spawnSync(process.execPath, [outfile], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 1); assert.equal(child.stdout, '');
  const lines = child.stderr.trim().split('\n'); assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { version: 1, outcome: 'held', code: 'DISCOVER_REFRESH_FAILED',
    publicManifest: 'unchanged-or-reconcile-private-receipt' });
  if (process.platform === 'linux') {
    // Exercise the actual ESM dependency graph and flock/file promotion without any service/provider traffic.
    const bundled = await import(pathToFileURL(outfile).href);
    const stateDirectory = join(directory, 'state'), publicDirectory = join(directory, 'public');
    await mkdir(stateDirectory, { mode: 0o700 }); await mkdir(publicDirectory, { mode: 0o755 });
    const catalog = { catalogRevision: '37', records: [{ youtubeId: 'abcdefghijk', artist: 'Fictional Artist', title: 'Fictional Song' }] };
    const result = await bundled.refreshDiscover({ version: 1, mode: 'publish', stateDirectory, publicDirectory,
      reviewedInputFile: join(directory, 'unused-reviewed.json') }, {
      catalog: async () => ({ version: 1, source: 'karaoke-nerds-public-projection', ...catalog,
        sourceDataSha256: createHash('sha256').update(JSON.stringify(catalog)).digest('hex') }),
      reviewed: { revision: '1', catalog: [], bindings: [], facts: [], popularity: [] },
      wikidata: async () => ({ version: 1, source: 'wikidata', decision: 'candidate', licence: 'CC0-1.0', credits: [], supplementalArtistReferences: [] }),
    });
    assert.equal(result.outcome, 'published'); assert.equal(result.coverage.recordings, 1);
  }
});
