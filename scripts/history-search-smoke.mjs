// Run after building: node scripts/history-search-smoke.mjs [screenshots-directory]
// Initializes a disposable show, closes it, then seeds synthetic history before reopening.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { waitForHostCondition } from './wait-for-host-condition.mjs';
import { waitForHostWindow } from './wait-for-host-window.mjs';

const repo = await realpath(resolve('.'));
const screenshots = process.argv[2] ? resolve(process.argv[2]) : null;
const requireFromRepo = createRequire(join(repo, 'package.json'));
const { _electron: electron } = requireFromRepo('playwright-core');
const executablePath = requireFromRepo('electron');
const tempRoot = await realpath(tmpdir());
const temp = await mkdtemp(join(tempRoot, 'tpv-history-qa-'));
const profile = join(temp, 'profile');
await mkdir(profile);
const canonicalProfile = await realpath(profile);
const fixture = join(temp, 'Paper Midnight - Café Signal.mp4');
await writeFile(join(profile, 'settings.json'), JSON.stringify({
  hostHandle: 'history-demo', hostSetupPending: false, boothName: 'KaraBooth History Demo', appearance: 'night',
  librarySourceFilters: ['local'], desktopUpdateMode: 'off', sharedCatalogEnabled: false, providerCatalogEnabled: false,
  youtubeSearchEnabled: false, mobileRoomDiscovery: false, bumperOnLaunch: false, singerScreenEnabled: false,
}));
const bootstrap = join(temp, 'bootstrap.cjs');
await writeFile(bootstrap, `
const { app, session } = require('electron');
const fs = require('node:fs');
app.setAppPath(process.env.TPV_QA_REPO);
app.setPath('userData', process.env.TPV_QA_PROFILE);
app.getVersion = () => ${JSON.stringify(requireFromRepo('./package.json').version)};
if (fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(process.env.TPV_QA_PROFILE)) throw new Error('Unsafe profile');
globalThis.fetch = async () => { throw new Error('External networking is disabled for the history rehearsal.'); };
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true })));
require(process.env.TPV_QA_ENTRY);
`);
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TPV_'))),
  TPV_QA_PROFILE: canonicalProfile, TPV_QA_REPO: repo, TPV_QA_ENTRY: await realpath(join(repo, 'dist/main/index.cjs')),
  XDG_CONFIG_HOME: join(temp, 'xdg-config'), XDG_DATA_HOME: join(temp, 'xdg-data'),
  APPDATA: join(temp, 'appdata'), LOCALAPPDATA: join(temp, 'localappdata') };
delete env.ELECTRON_RUN_AS_NODE;
const args = [bootstrap, `--user-data-dir=${canonicalProfile}`, '--mute-audio'];
if (process.env.TPV_TEST_NO_SANDBOX === '1') args.push('--no-sandbox');
let app;
try {
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  const firstHost = await waitForHostWindow(app);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=10',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', fixture], { windowsHide: true, timeout: 30000 });
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, fixture);
  await firstHost.evaluate(() => window.tpv.importFiles('files'));
  await waitForHostCondition(firstHost, () => window.tpv.getState().then(state => state.versions.length === 1));
  const [recording] = (await firstHost.evaluate(() => window.tpv.getState())).versions;
  assert.equal(recording.title, 'Café Signal');
  await firstHost.evaluate(versionId => window.tpv.mutateCollections({ type: 'add', playlistId: 'kj-picks', versionId }), recording.id);
  await app.close(); app = undefined;
  // The first run created and closed a valid show database; no other writer is active.
  const db = new DatabaseSync(join(profile, 'show.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO performance_history VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('history-1', 'singer-one', 'José', recording.id, recording.title, recording.artist, 'completed', '2026-11-09T00:00:00Z');
    insert.run('history-2', 'singer-two', 'Casey', 'v2', 'Open Skyline', 'Maple Circuit', 'skipped', '2026-11-10T00:00:00Z');
    insert.run('history-3', 'singer-one', 'José', 'v3', 'Open Skyline', 'Maple Circuit', 'completed', '2026-11-11T00:00:00Z');
  } finally { db.close(); }
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  const host = await waitForHostWindow(app);
  const hostWindow = await app.browserWindow(host);
  await host.waitForFunction(() => !!window.tpv);
  const exportFile = join(temp, 'exported-history.csv');
  await app.evaluate(({ dialog }, path) => {
    globalThis.tpvHistoryDestination = path;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: globalThis.tpvHistoryDestination });
  }, exportFile);
  const result = await host.evaluate(async () => window.tpv.command({ type: 'addSinger', singer: { id: 'singer-one', name: 'José' } }));
  assert.equal(result.ok, true);
  await host.getByRole('button', { name: 'Collections', exact: true }).click();
  await host.getByRole('button', { name: 'History', exact: true }).click();
  const history = host.getByRole('region', { name: 'Library collections' });
  await history.getByText('Café Signal', { exact: true }).waitFor();
  const openRecording = async (name, via = 'Enter') => {
    const title = history.getByRole('button', { name, exact: true });
    assert.equal(await title.getAttribute('aria-haspopup'), 'dialog');
    await title.focus();
    await title.press(via);
    const details = host.getByRole('dialog', { name, exact: true });
    await details.waitFor();
    await host.waitForFunction(name => document.activeElement?.matches('dialog h2') &&
      document.activeElement.textContent === name, name);
    return { details, title };
  };
  const closeRecording = async ({ details, title }, escape = true) => {
    if (escape) await host.keyboard.press('Escape');
    else await details.getByRole('button', { name: 'Close', exact: true }).click();
    await details.waitFor({ state: 'hidden' });
    await host.waitForFunction(name => document.activeElement?.getAttribute('aria-haspopup') === 'dialog' &&
      document.activeElement.textContent === name, await title.textContent());
  };
  if (screenshots) {
    await hostWindow.evaluate(win => { win.unmaximize(); win.setContentSize(780, 600); });
    await host.evaluate(() => window.tpv.saveSettings({ hostZoom: 140 }));
    await host.waitForFunction(() => Math.abs(innerWidth - 780 / 1.4) < 4);
    await mkdir(screenshots, { recursive: true });
  }
  const saved = await openRecording('Café Signal');
  assert.equal(await saved.details.getByRole('button', { name: 'Add to Queue', exact: true }).isEnabled(), true);
  if (screenshots) {
    for (const name of ['Add to Queue', 'Close']) {
      const button = saved.details.getByRole('button', { name, exact: true });
      assert.equal(await button.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const center = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
        return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight &&
          !!center && element.contains(center);
      }), true, name + ' should remain visible and unobstructed at 140%');
    }
    await host.mouse.move(2, 2);
    await host.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const capture = await hostWindow.evaluate(async win => ({ size: win.getContentSize(), zoom: win.webContents.getZoomFactor(),
      png: (await win.capturePage()).toPNG().toString('base64') }));
    assert.deepEqual(capture.size, [780, 600]);
    assert.ok(Math.abs(capture.zoom - 1.4) < 0.01);
    await writeFile(join(screenshots, 'host-track-details-history-compact-night.png'), Buffer.from(capture.png, 'base64'));
  }
  await closeRecording(saved);

  await host.getByRole('searchbox', { name: 'Search library' }).fill('unrelated search');
  await host.getByRole('combobox', { name: 'Filter songs' }).selectOption('duets');
  await host.getByRole('button', { name: 'Collections', exact: true }).click();
  await host.getByRole('button', { name: 'History', exact: true }).click();
  const reveal = await openRecording('Café Signal');
  await reveal.details.getByRole('button', { name: 'Find in Song Library', exact: true }).click();
  await reveal.details.waitFor({ state: 'hidden' });
  await host.waitForFunction(() => document.activeElement?.matches('[data-song-result][aria-current="true"] .host-track-title') &&
    document.activeElement.textContent === 'Café Signal');
  assert.equal(await host.locator('[data-song-result]').count(), 1);
  await host.getByRole('button', { name: 'Collections', exact: true }).click();

  await history.getByRole('button', { name: 'KJ Picks', exact: true }).click();
  await closeRecording(await openRecording('Café Signal', 'Space'), false);
  await history.getByRole('button', { name: 'Imported', exact: true }).click();
  await closeRecording(await openRecording('Café Signal'));
  await history.getByRole('button', { name: 'History', exact: true }).click();
  const search = history.getByRole('searchbox', { name: 'Search history' });
  await search.fill('maple skyline');
  assert.equal(await history.getByText('Open Skyline', { exact: true }).count(), 2);
  assert.equal(await history.getByText('Café Signal', { exact: true }).count(), 0);
  await history.getByLabel('Filter by singer').selectOption('singer-one');
  assert.equal(await history.getByText('Open Skyline', { exact: true }).count(), 1);
  const missing = await openRecording('Open Skyline');
  await missing.details.getByText('This recording is no longer available in the library.', { exact: true }).waitFor();
  assert.equal(await missing.details.getByRole('button', { name: 'Add to Queue', exact: true }).count(), 0);
  await closeRecording(missing, false);
  await search.fill('jose cafe');
  await history.getByText('Café Signal', { exact: true }).waitFor();
  await history.getByRole('button', { name: 'Export matching history…' }).click();
  await history.getByText('Exported 1 performance to CSV.', { exact: true }).waitFor();
  const csv = await readFile(exportFile, 'utf8');
  assert.ok(csv.startsWith('\uFEFF"Performed at"'));
  assert.ok(csv.includes('José'));
  assert.equal(csv.includes('Casey'), false);
  await history.getByRole('button', { name: 'Export matching history…' }).click();
  await history.getByText('That file already exists. Choose a new filename; existing files are never replaced.', { exact: true }).waitFor();
  assert.equal(await readFile(exportFile, 'utf8'), csv);
  await search.fill('not a song');
  await history.getByText('No performances match the current search and singer filter.', { exact: true }).waitFor();
  assert.equal((await host.evaluate(() => window.tpv.getCollections())).history.length, 3, 'Searching must not modify history.');
  console.log('History search/export, Collections track details, keyboard activation and focus restore passed in an isolated profile.');
} finally {
  if (app) await app.close();
  const actual = await realpath(temp);
  if (dirname(actual) !== tempRoot || !actual.startsWith(tempRoot + sep) || !basename(actual).startsWith('tpv-history-qa-'))
    throw new Error('Unsafe history smoke cleanup path.');
  await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
