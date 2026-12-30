// Run after npm run build. Uses the native host, an isolated show profile,
// and a synthetic HTTPS response. No provider login, downloads or playback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForHostCondition } from './wait-for-host-condition.mjs';
import { waitForHostWindow } from './wait-for-host-window.mjs';

const repo = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const require = createRequire(join(repo, 'package.json'));
const { _electron: electron } = require('playwright-core');
const metadata = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const executablePath = process.env.TPV_TEST_ELECTRON_EXE ?? require('electron');
const artifactSetting = process.env.TPV_TEST_ARTIFACT_DIR;
const output = artifactSetting ? await realpath(artifactSetting) : undefined;
const temporaryRoot = await realpath(tmpdir());
const temp = await mkdtemp(join(temporaryRoot, 'tpv-discover-window-'));
const profile = join(temp, 'profile');
const exactVideo = 'discovery02';
const track = (youtubeId, title, brandCode = 'DEMO') => ({ youtubeId, title, artist: 'Synthetic Artist', brandCode });
const songs = [
  {
    id: 'variant-song', title: 'A Clean Take', artist: 'Synthetic Artist', genres: ['Rock', 'Pop'], styles: ['Indie'], moods: ['Upbeat'],
    releaseYear: 2002, originalBpm: 124, originalKeys: ['G major'], popularity: { listeners: 900, listens: 2400, observedAt: '2026-12-06T12:00:00.000Z' },
    recordings: [track('discovery01', 'A Clean Take'), { ...track(exactVideo, 'A Clean Take (Duet)', 'DUET'), catalogNumber: 'DUET-64', durationSeconds: 239, arrangementBpm: 120, arrangementKeys: ['F major'] }],
  },
  {
    id: 'rock-song', title: 'B Sunday Lights', artist: 'Synthetic Artist', genres: ['Rock'], styles: ['Indie'], moods: ['Upbeat'],
    popularity: { listeners: 300, listens: 900, observedAt: '2026-12-06T12:00:00.000Z' }, recordings: [track('discovery03', 'B Sunday Lights')],
  },
  {
    id: 'pop-song', title: 'C Painted Sky', artist: 'Synthetic Artist', genres: ['Pop'], styles: ['Indie'], moods: ['Upbeat'],
    popularity: { listeners: 200, listens: 500, observedAt: '2026-12-06T12:00:00.000Z' }, recordings: [track('discovery04', 'C Painted Sky')],
  },
  ...Array.from({ length: 18 }, (_, index) => {
    const title = 'Rehearsal ' + String(index).padStart(2, '0');
    return { id: 'rehearsal-' + index, title, artist: 'Synthetic Artist', genres: ['Rock'], styles: ['Indie'], moods: ['Quiet'],
      recordings: [track('fixture' + String(index).padStart(4, '0'), title)] };
  }),
  { id: 'unclassified', title: 'One Untagged Song', artist: 'Synthetic Artist', genres: [], styles: [], moods: [],
    recordings: [track('discovery05', 'One Untagged Song')] },
];

const edition = songs => {
  const body = JSON.stringify({ version: 1, catalogRevision: '37', songs });
  const sha256 = createHash('sha256').update(body).digest('hex');
  const part = { file: 'discover-' + sha256 + '.json', sha256, bytes: Buffer.byteLength(body) };
  const manifest = { version: 1, catalogRevision: '37', metadataRevision: sha256, generatedAt: '2026-12-29T00:00:00Z', parts: [part],
    coverage: { songs: songs.length, recordings: songs.length + 1, genres: songs.length - 1, styles: songs.length - 1, moods: songs.length - 1, unclassified: 1 } };
  return { manifest, body };
};
const first = edition(songs);
const updated = edition(songs.map(song => song.id === 'rock-song' ? { ...song, genres: ['Rock', 'Pop'] } : song));
let app;
try {
  await mkdir(profile, { mode: 0o700 });
  await writeFile(join(temp, 'package.json'), JSON.stringify({ name: metadata.name, version: metadata.version, main: 'bootstrap.cjs' }));
  await writeFile(join(profile, 'settings.json'), JSON.stringify({
    appearance: 'day', masterVolume: 0, autoApprove: false, autoAdvance: false, autoStartQueued: false, bumperOnLaunch: false,
    localControlEnabled: true, sharedCatalogEnabled: false, providerCatalogEnabled: false, youtubeSearchEnabled: false,
    ratingProfileConfigFile: join(temp, 'unused-ratings.json'),
  }));
  await writeFile(join(temp, 'bootstrap.cjs'), [
    "const {app,session}=require('electron');",
    'app.setPath("userData",process.env.TPV_QA_PROFILE);app.setAppPath(process.env.TPV_QA_REPO);',
    'let catalog='+JSON.stringify(first)+';globalThis.checks=0;',
    'globalThis.fetch=async input=>{',
    '  if(String(input)==="https://apps.thepropervolume.com/v1/catalog/discover-manifest-v1.json"){',
    '    ++globalThis.checks;',
    '    if(globalThis.refreshGate) { await globalThis.refreshGate; catalog='+JSON.stringify(updated)+'; }',
    '    return Response.json(catalog.manifest);',
    '  }',
    '  if(String(input)!=="https://apps.thepropervolume.com/v1/catalog/"+catalog.manifest.parts[0].file)throw new Error("Network disabled for Discover rehearsal");',
    '  return new Response(catalog.body,{headers:{"content-type":"application/json"}});',
    '};',
    'app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},(_details,done)=>done({cancel:true})));',
    'require(process.env.TPV_QA_ENTRY);',
  ].join('\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TPV_') && key !== 'ELECTRON_RUN_AS_NODE'));
  Object.assign(env, { TPV_QA_PROFILE: await realpath(profile), TPV_QA_REPO: repo, TPV_QA_ENTRY: join(repo, 'dist/main/index.cjs'),
    APPDATA: join(temp, 'appdata'), LOCALAPPDATA: join(temp, 'localappdata'), XDG_CONFIG_HOME: join(temp, 'config'), XDG_DATA_HOME: join(temp, 'data') });
  const args = [temp, '--user-data-dir=' + profile, '--mute-audio', '--disable-background-networking'];
  if (process.env.TPV_TEST_NO_SANDBOX === '1') args.push('--no-sandbox');
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), await realpath(profile));
  const host = await waitForHostWindow(app);
  const window = await app.browserWindow(host);
  await window.evaluate(handle => { handle.unmaximize(); handle.setContentSize(780, 600); });
  await waitForHostCondition(host, () => innerWidth === 780 && innerHeight === 600);
  await host.getByRole('button', { name: 'Collections', exact: true }).click();
  await host.getByRole('button', { name: 'Discover', exact: true }).click();
  const discover = host.getByRole('region', { name: 'Discover', exact: true });
  const settled = async () => {
    await host.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await waitForHostCondition(host, () => !document.querySelector('.discover-edition button:disabled'));
  };
  const summary = name => discover.locator('summary').filter({ hasText: new RegExp('^' + name + '$') });
  const sort = discover.getByRole('combobox', { name: 'Sort' });
  const rows = discover.locator('article');
  await discover.getByText('A Clean Take', { exact: true }).waitFor();
  await discover.getByRole('button', { name: /^Pop, / }).click();
  await settled();
  assert.equal(await rows.count(), 2);
  await summary('Genres').click();
  await discover.getByRole('button', { name: /^Rock, / }).click();
  await settled();
  assert.equal(await rows.count(), 21);
  await summary('Genres').click();
  await summary('Style and mood').click();
  await discover.getByRole('button', { name: 'Indie', exact: true }).click();
  await discover.getByRole('button', { name: 'Upbeat', exact: true }).click();
  await discover.locator('summary').filter({ hasText: 'Style and mood' }).click();
  await settled();
  assert.equal(await rows.count(), 3);
  await sort.selectOption('listened');
  await settled();
  assert.match(await rows.first().innerText(), /900 listeners/);
  const prepareCompact = async () => {
    // Windows can post a default audio route notice at startup, adding a scrollbar.
    const audio = host.getByRole('button', { name: 'Dismiss Audio output notice', exact: true });
    if (await audio.isVisible()) await audio.click();
    await host.evaluate(() => {
      document.querySelector('.main-panel').scrollTop = 0;
      document.querySelector('.app').scrollTop = 0;
    });
    await settled();
  };
  await prepareCompact();
  const measure = () => host.evaluate(() => {
    const panel = document.querySelector('.main-panel').getBoundingClientRect();
    const transport = document.querySelector('.transport').getBoundingClientRect();
    const sidebar = document.querySelector('.sidebar');
    const rows = [...document.querySelectorAll('.discover-song')].map(row => row.getBoundingClientRect());
    return { width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
      complete: rows.filter(row => row.top >= panel.top && row.bottom <= Math.min(panel.bottom, transport.top)).length,
      transportVisible: transport.top >= 0 && transport.bottom <= innerHeight + 1,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth || sidebar.scrollWidth > sidebar.clientWidth };
  });
  const compactDay = await measure();
  if (output) await host.screenshot({ path: join(output, 'desktop-discover-day-780x600.png') });
  assert.equal(compactDay.complete, 3, JSON.stringify(compactDay));
  assert.equal(compactDay.transportVisible, true);
  assert.equal(compactDay.horizontalOverflow, false);
  assert.equal(compactDay.theme, 'day');

  const refresh = host.getByRole('button', { name: 'Refresh Discover Metadata', exact: true });
  const refreshCli = async group => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(repo, 'dist/control/cli.cjs'),
      '--json', '--profile-dir', env.TPV_QA_PROFILE, group, 'refresh'], { windowsHide: true, timeout: 15000 });
    return JSON.parse(stdout).result.status;
  };
  // With a catalog check pending, keyboard focus stays on Refresh. A concurrent
  // request from a different control surface must not start a second transfer.
  assert.doesNotMatch(await rows.nth(1).innerText(), /Rock · Pop/);
  await app.evaluate(() => {
    globalThis.checks = 0;
    globalThis.refreshGate = new Promise(done => { globalThis.finishRefresh = done; });
  });
  await host.getByRole('button', { name: 'Singer Playlists', exact: true }).focus();
  await host.keyboard.press('Shift+Tab');
  assert.equal(await refresh.evaluate(element => element.matches(':focus-visible')), true);
  await host.getByRole('tooltip').filter({ hasText: 'Update Discover tags' }).waitFor();
  if (output) await host.screenshot({ path: join(output, 'collections-refresh-compact-day.png') });
  await refresh.press('Enter');
  await host.getByText('Refreshing Discover metadata…', { exact: true }).waitFor();
  assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
  assert.equal(await refresh.evaluate(element => element === document.activeElement), true);
  await host.keyboard.press('Enter');
  assert.equal(await refreshCli('collections'), 'in-progress');
  assert.equal(await app.evaluate(() => globalThis.checks), 1);
  await app.evaluate(() => { globalThis.finishRefresh(); globalThis.refreshGate = null; });
  const refreshed = host.getByText(/Discover metadata is up to date/);
  await refreshed.waitFor();
  await rows.nth(1).getByText(/Rock · Pop/).waitFor();
  await settled();
  assert.equal(await refresh.getAttribute('aria-disabled'), 'false');
  assert.equal(await refresh.evaluate(element => element === document.activeElement), true);
  assert.equal(await sort.inputValue(), 'listened');
  assert.equal(await rows.count(), 3);
  await host.getByRole('button', { name: 'Dismiss message', exact: true }).click();

  const singleTitle = discover.getByRole('button', { name: 'B Sunday Lights', exact: true });
  await singleTitle.focus();
  await singleTitle.press('Enter');
  const details = host.getByRole('dialog', { name: 'B Sunday Lights', exact: true });
  await details.getByRole('button', { name: 'Find in Song Library', exact: true }).waitFor();
  await host.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  assert.equal(await singleTitle.evaluate(element => element === document.activeElement), true);

  await discover.getByText('2 recordings', { exact: true }).click();
  const duelChoice = discover.getByRole('button', { name: 'A Clean Take (Duet) · DUET', exact: true });
  assert.match(await duelChoice.innerText(), /DUET-64 · 3:59 · Karaoke arrangement · 120 BPM · F major/);
  await duelChoice.focus();
  await duelChoice.press('Enter');
  const library = host.getByRole('list', { name: 'Songs' });
  const exactRow = library.getByRole('listitem').filter({ hasText: /A Clean Take \(Duet\)/ });
  await exactRow.waitFor();
  assert.equal(await library.getByRole('listitem').count(), 1);
  assert.equal(await exactRow.getAttribute('aria-current'), 'true');
  await exactRow.focus();
  await exactRow.press('Enter');
  const dialog = host.getByRole('dialog', { name: 'Add to Queue' });
  await dialog.waitFor();
  await dialog.getByRole('combobox').selectOption('__new__');
  await dialog.getByLabel('New singer name', { exact: true }).fill('Discover Rehearsal Singer');
  await dialog.getByRole('button', { name: 'Add to Queue', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await waitForHostCondition(host, async () => (await window.tpv.getState()).requests.length === 1);
  const state = await host.evaluate(() => window.tpv.getState());
  assert.equal(state.versions.find(version => version.id === state.requests[0].versionId)?.source.videoId, exactVideo);
  assert.equal(state.playback, null);
  await host.getByRole('button', { name: 'Back to Discover', exact: true }).click();
  await discover.getByText('A Clean Take', { exact: true }).waitFor();
  assert.equal(await sort.inputValue(), 'listened');
  assert.equal(await host.evaluate(() => document.activeElement.textContent), '2 recordings');
  await settled();
  assert.equal(await rows.count(), 3);
  assert.equal(await discover.getByRole('button', { name: 'Remove Rock genre' }).count(), 1);
  assert.equal(await discover.getByRole('button', { name: 'Remove Pop genre' }).count(), 1);
  const dismissNotice = host.getByRole('button', { name: 'Dismiss message', exact: true });
  if (await dismissNotice.isVisible()) await dismissNotice.click();

  await host.evaluate(() => window.tpv.saveSettings({ appearance: 'night' }));
  await waitForHostCondition(host, () => document.documentElement.dataset.theme === 'night');
  await prepareCompact();
  const compactNight = await measure();
  assert.equal(compactNight.complete, 3);
  assert.equal(compactNight.transportVisible, true);
  assert.equal(compactNight.horizontalOverflow, false);
  if (output) await host.screenshot({ path: join(output, 'desktop-discover-night-780x600.png') });

  await discover.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await discover.getByRole('button', { name: 'Unclassified', exact: true }).click();
  await discover.getByText('One Untagged Song', { exact: true }).waitFor();
  await waitForHostCondition(host, () => document.querySelectorAll('.discover-song').length === 1);
  assert.equal(await rows.count(), 1);
  await discover.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await sort.selectOption('sung');
  await settled();
  const rehearsal = discover.getByRole('button', { name: 'Find Rehearsal 06 in Library', exact: true });
  await rehearsal.scrollIntoViewIfNeeded();
  const mainPanel = host.locator('main.main-panel');
  await waitForHostCondition(host, () => document.querySelector('.main-panel').scrollTop > 80);
  const before = await mainPanel.evaluate(panel => panel.scrollTop);
  await rehearsal.click();
  await host.getByRole('button', { name: 'Back to Discover', exact: true }).click();
  await discover.getByText('Rehearsal 06', { exact: true }).waitFor();
  assert.equal(await sort.inputValue(), 'sung');
  const after = await mainPanel.evaluate(panel => panel.scrollTop);
  assert.ok(Math.abs(after - before) < 24, 'Discover scroll moved from ' + before + ' to ' + after + ' on return from Song Library');
  await window.evaluate(handle => handle.webContents.setZoomFactor(1.4));
  await waitForHostCondition(host, () => innerWidth < 600);
  await mainPanel.evaluate(panel => {
    panel.scrollTop = 0;
    panel.scrollIntoView({ block: 'start' });
  });
  await settled();
  const heading = await host.locator('.collections-heading').boundingBox();
  const tabs = await host.locator('.collections-nav').boundingBox();
  assert.ok(heading.y >= 0 && heading.y + heading.height < tabs.y);
  const rail = await host.locator('.transport').boundingBox();
  assert.ok(tabs.y + tabs.height < rail.y);
  if (output) {
    const image = await window.evaluate(async handle => (await handle.webContents.capturePage()).toPNG().toString('base64'));
    await writeFile(join(output, 'collections-refresh-enlarged-night.png'), Buffer.from(image, 'base64'));
  }
  // The sticky transport can cover the bottom of the scrollable panel at 140%.
  await rows.first().evaluate(row => row.scrollIntoView({ block: 'start' }));
  await settled();
  const enlarged = await measure();
  assert.ok(enlarged.complete >= 1, JSON.stringify(enlarged));
  await window.evaluate(handle => { handle.webContents.setZoomFactor(1); handle.setContentSize(1366, 940); });
  await waitForHostCondition(host, () => innerWidth === 1366);
  await mainPanel.evaluate(panel => { panel.scrollTop = 0; });
  await refresh.hover();
  await host.getByRole('tooltip').filter({ hasText: 'Update Discover tags' }).waitFor();
  if (output) await host.screenshot({ path: join(output, 'collections-refresh-night.png') });
  await summary('Catalog').click();
  await discover.getByRole('button', { name: 'My library', exact: true }).click();
  await settled();
  assert.equal(await rows.count(), 1);
  await discover.getByText('A Clean Take (Duet)', { exact: true }).waitFor({timeout:4000});
  await discover.getByRole('button', { name: 'Refresh', exact: true }).click();
  await refreshed.waitFor();
  await settled();
  assert.equal(await rows.count(), 1);
  await host.getByRole('button', { name: 'Dismiss message', exact: true }).click();
  if (output) await host.screenshot({ path: join(output, 'desktop-discover-library-night.png') });
  await discover.getByRole('button', { name: 'My library', exact: true }).click();
  await settled();
  await summary('Genres').click();
  await summary('Style and mood').click();
  await settled();
  if (output) await host.screenshot({ path: join(output, 'desktop-discover-catalog-night.png') });
  const imported = host.getByRole('button', { name: 'Imported', exact: true });
  await imported.click();
  // File and both CLI spellings must be usable without mounting Discover.
  assert.equal(await refreshCli('collections'), 'started');
  await refreshed.waitFor();
  assert.equal(await imported.getAttribute('aria-pressed'), 'true');
  await host.getByRole('button', { name: 'Dismiss message', exact: true }).click();
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const find = name => Menu.getApplicationMenu().items.find(item => item.label === name)?.submenu?.items
      .find(item => item.label === 'Refresh Discover Metadata');
    const item = find('File');
    if (!item?.enabled || find('View')) throw Error('Check the Discover refresh menu placement');
    item.click(item, BrowserWindow.getFocusedWindow(), {});
  });
  await refreshed.waitFor();
  assert.equal(await imported.getAttribute('aria-pressed'), 'true');
  await host.getByRole('button', { name: 'Dismiss message', exact: true }).click();
  assert.equal(await refreshCli('library'), 'started');
  await refreshed.waitFor();
  assert.equal(await imported.getAttribute('aria-pressed'), 'true');
  await host.getByRole('button', { name: 'Dismiss message', exact: true }).click();
  await host.getByRole('button', { name: 'Sources', exact: true }).click();
  const files = host.getByRole('region', {name:'Filesystem',exact:true});
  await files.getByRole('button',{ name:'Add Folder…' }).waitFor();
  if (output) await host.screenshot({ path: join(output, 'desktop-sources-files-night.png') });
  await files.getByRole('button',{ name:'Manage Files and Folders…' }).click();
  const manager = host.getByRole('dialog', {name:'Manage Library Files and Folders'});
  await manager.getByRole('button',{ name:/^Folders/ }).click();
  await manager.getByRole('button',{ name:'Choose Folder to Remove…' }).waitFor();
  if (output) await host.screenshot({ path: join(output, 'desktop-files-folders-night.png') });
  await manager.getByRole('button',{ name:'Close' }).click();
  const reads = await app.evaluate(() => globalThis.checks);
  await host.evaluate(async () => {
    const { settings } = await window.tpv.getSettings();
    await window.tpv.saveSettings({ sourceVisibility: { ...settings.sourceVisibility, karaokenerds: false } });
  });
  assert.equal(await refreshCli('collections'), 'started');
  await host.getByText(/Discover checked your local library only/).waitFor();
  assert.equal(await app.evaluate(() => globalThis.checks), reads);
  assert.equal(await files.isVisible(), true);
  assert.equal(enlarged.transportVisible, true);
  assert.equal(enlarged.horizontalOverflow, false);
  console.log(JSON.stringify({ compactDay, compactNight, enlarged, exactRecording: exactVideo, queueCommitted: true, playback: false, restoredScroll: after }));
} finally {
  if (app) await app.close();
  if (temp.startsWith(temporaryRoot + sep) && await realpath(temp) === temp) await rm(temp, { recursive: true, force: true });
}
