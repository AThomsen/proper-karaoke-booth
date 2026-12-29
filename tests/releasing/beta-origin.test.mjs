import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const version = '0.10.48', commit = 'a'.repeat(40), tag = 'v1.0.0-beta.1';
const repository = 'https://github.com/thepropervolume/proper-karaoke-booth';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const record = (name, body) => ({ file: name, bytes: Buffer.byteLength(body), sha256: hash(body) });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'booth-beta-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts'), directory = join(root, 'metadata');
  await Promise.all([mkdir(scripts), mkdir(directory)]);
  for (const file of ['release-artifacts.mjs', 'release-screenshots.mjs', 'render-downloads.mjs']) {
    await cp(join(repo, 'scripts', file), join(scripts, file));
  }
  await cp(join(repo, 'deploy', 'booth-downloads', 'beta-web.mjs'), join(root, 'beta-web.mjs'));
  const { releaseAssetNames } = await import(pathToFileURL(join(scripts, 'release-artifacts.mjs')));
  const { verifyBetaWeb } = await import(pathToFileURL(join(root, 'beta-web.mjs')));
  const { renderDownloads } = await import(pathToFileURL(join(scripts, 'render-downloads.mjs')));
  const names = releaseAssetNames(version).filter(name => !['release-manifest.json', 'SHA256SUMS.txt'].includes(name));
  const artifacts = names.map(name => record(name, 'synthetic ' + name));
  const manifest = { version, sourceCommit: commit, tag, channel: 'beta', hosting: 'github', artifacts };
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  const sums = [...artifacts, record('release-manifest.json', serialized)]
    .map(item => `${item.sha256}  ${item.file}\n`).join('');
  await Promise.all([
    writeFile(join(directory, 'release-manifest.json'), serialized),
    writeFile(join(directory, 'SHA256SUMS.txt'), sums),
    writeFile(join(directory, 'RELEASE_NOTES.md'), 'synthetic RELEASE_NOTES.md'),
  ]);
  const release = { tag_name: tag, draft: false, prerelease: true,
    assets: [...artifacts, record('release-manifest.json', serialized), record('SHA256SUMS.txt', sums)]
      .map(item => ({ name: item.file, size: item.bytes, digest: 'sha256:' + item.sha256, state: 'uploaded',
        browser_download_url: `${repository}/releases/download/${tag}/${item.file}` })) };
  const github = async path => path.startsWith('/releases/tags/') ? release : { sha: commit };
  return { directory, manifest, release, github, verifyBetaWeb, renderDownloads };
}

test('verifies every uploaded public beta asset and preserves local metadata links', async t => {
  const { directory, manifest, github, verifyBetaWeb, renderDownloads } = await fixture(t);
  await verifyBetaWeb(directory, version, commit, tag, github);
  for (const versionPage of [true, false]) {
    const page = await renderDownloads(manifest, { versionPage });
    const root = versionPage ? './' : `./v${version}/`;
    assert.match(page, /Beta preview v1\.0\.0-beta\.1 · Build 0\.10\.48/);
    assert.ok(page.includes(`href="${repository}/releases/download/${tag}/Proper-Karaoke-Booth-${version}-windows-x64-setup.exe"`));
    assert.ok(page.includes(`href="${root}SHA256SUMS.txt"`));
    assert.ok(!page.includes('./latest/'));
  }
  const stable = { ...manifest, tag: 'v' + version };
  delete stable.channel;
  delete stable.hosting;
  const regular = await renderDownloads(stable, { betaAvailable: true });
  assert.ok(regular.includes('href="./beta/"'));
  assert.ok(regular.includes('./latest/Proper-Karaoke-Booth-windows-x64-setup.exe'));
});

test('promote only the advertised, validated preview newer than the stable version', async t => {
  const { newerPublishedBeta } = await import('../../scripts/render-downloads.mjs');
  const { directory, manifest } = await fixture(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const root = join(directory, 'beta');
  const build = join(root, 'v' + manifest.version);
  assert.equal(await newerPublishedBeta(directory, '0.9.0'), false);
  await mkdir(build, { recursive: true });
  await writeFile(join(root,'index.html'), '<a href="./v' + manifest.version + '/release-manifest.json">manifest</a>');
  await writeFile(join(build,'release-manifest.json'), JSON.stringify(manifest));
  assert.equal(await newerPublishedBeta(directory, '0.10.47'), true);
  assert.equal(await newerPublishedBeta(directory, '0.10.48'), false);
  assert.equal(await newerPublishedBeta(directory, '0.10.50'), false);
  assert.equal(await newerPublishedBeta(directory, '1.0.0'), false);
  assert.equal(await newerPublishedBeta(directory, '1.3.0'), false);
  await writeFile(join(build,'release-manifest.json'), '{');
  assert.equal(await newerPublishedBeta(directory, '0.9.0'), false);
});

test('rejects changed public beta assets, source, release type, and metadata', async t => {
  const { directory, release, github, verifyBetaWeb } = await fixture(t);
  const verify = () => verifyBetaWeb(directory, version, commit, tag, github);
  release.draft = true;
  await assert.rejects(verify);
  release.draft = false;
  release.prerelease = false;
  await assert.rejects(verify);
  release.prerelease = true;
  const asset = release.assets.pop();
  await assert.rejects(verify);
  release.assets.push(asset);
  asset.digest = 'sha256:' + 'b'.repeat(64);
  await assert.rejects(verify);
  await assert.rejects(() => verifyBetaWeb(directory, version, commit, tag,
    async path => path.startsWith('/releases/') ? release : { sha: 'b'.repeat(40) }));
  await writeFile(join(directory, 'RELEASE_NOTES.md'), 'changed metadata');
  await assert.rejects(verify);
});
