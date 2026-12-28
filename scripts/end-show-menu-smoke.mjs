// Native Electron menu/End Show rehearsal for a disposable, muted local profile.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { waitForHostCondition } from './wait-for-host-condition.mjs';
import { waitForHostWindow } from './wait-for-host-window.mjs';

const run = promisify(execFile);
const repo = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const require = createRequire(join(repo, 'package.json'));
const { _electron: electron } = require('playwright-core');
const playbackOnly = process.argv[2] === '--native-playback';
const native = process.argv[2] === '--native' || playbackOnly;
if (process.argv.length > (native ? 3 : 2) || native && process.platform !== 'win32')
  throw Error('Usage: node scripts/end-show-menu-smoke.mjs [--native | --native-playback] (Windows desktop only for native screenshots)');
const entry = await realpath(join(repo, 'dist/main/index.cjs'));
const cliEntry = await realpath(join(repo, 'dist/control/cli.cjs'));
const root = await realpath(tmpdir());
const temp = await mkdtemp(join(root, 'tpv-end-show-menu-'));
const profile = join(temp, 'profile');
const bootstrap = join(temp, 'bootstrap.cjs');
const output = join(repo, 'release', 'end-show-menu-qa');
const files = [join(temp, 'QA Artist - Completed Rehearsal.mp4'), join(temp, 'QA Artist - Final Rehearsal.mp4')];
const screenshot = join(repo, 'scripts', 'capture-windows-end-show.ps1');
const shotNames = [];
let app, nativeHost, phase = 'prepare fixture';

async function cli(...args) {
  try {
    const result = await run(process.execPath, [cliEntry, '--json', '--profile-dir', profile, ...args],
      { windowsHide: true, timeout: 20000 });
    return { code: 0, ...result };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return error;
  }
}

async function showStatus() {
  const result = await cli('show', 'status');
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.ok, true);
  return body.result;
}

async function verifyEnded(requestsCleared) {
  let status;
  for (let attempt = 0; attempt < 20; attempt++) {
    status = await showStatus();
    if (status.phase !== 'ending') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(status.phase, 'ended', status.message);
  assert.equal(status.requestsCleared, requestsCleared);
}

const runtimeMenu = async labels => app.evaluate(({ Menu }, path) => {
  let menu = Menu.getApplicationMenu(), item;
  for (const label of path) {
    item = menu?.items.find(entry => entry.label === label);
    if (!item) throw Error('Missing native menu path: ' + path.join(' / '));
    menu = item.submenu;
  }
  return { enabled: item.enabled, accelerator: item.accelerator ?? null, registerAccelerator: item.registerAccelerator ?? null };
}, labels);

async function capture(mode, name, button = '') {
  const path = name ? join(output, name) : '';
  const command = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', screenshot,
    '-OwnerProcessId', String(nativeHost.processId), '-OwnerHandle', nativeHost.handle, '-Surface', mode];
  if (path) command.push('-OutputFile', path);
  if (button) command.push('-Button', button);
  await run('powershell.exe', command, { windowsHide: true, timeout: 12000 });
  if (name) shotNames.push(name);
}

async function captureMenu(labels, name, x) {
  for (let attempt = 0; ; attempt++) {
    await app.evaluate(({ Menu, BrowserWindow }, { labels, x }) => {
      const host = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/'));
      if (!host?.isVisible()) throw Error('The disposable host must be visible.');
      host.moveTop(); host.focus();
      let menu = Menu.getApplicationMenu();
      for (const label of labels) {
        menu = menu?.items.find(item => item.label === label)?.submenu;
        if (!menu) throw Error('Missing native submenu: ' + labels.join(' / '));
      }
      globalThis.endShowQa.popup = menu;
      globalThis.endShowQa.popupClosed = false;
      menu.popup({ window: host, x, y: 0, callback: () => { globalThis.endShowQa.popupClosed = true; } });
    }, { labels, x });
    try {
      await capture('menu', name);
      return;
    } catch (error) {
      if (attempt >= 2 || !/native menu is not owned|overlaps the disposable capture area/.test(error.stderr ?? '')) throw error;
    } finally {
      await app.evaluate(({ BrowserWindow }) => {
        const host = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/'));
        if (!globalThis.endShowQa.popupClosed) globalThis.endShowQa.popup.closePopup(host);
      });
      await waitForHostCondition(app, () => globalThis.endShowQa.popupClosed, undefined, { timeout: 5000 });
    }
  }
}

const chooseEndShow = response => app.evaluate(({ Menu, BrowserWindow }, response) => {
  const host = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/'));
  if (!host?.isVisible()) throw Error('The disposable host must be visible.');
  const find = (menu, label) => menu?.items.find(item => item.label === label);
  const show = find(Menu.getApplicationMenu(), 'Show');
  const manage = find(show?.submenu, 'Manage Show');
  const action = find(manage?.submenu, 'End Show…');
  if (!action?.enabled) throw Error('End Show is not available.');
  globalThis.endShowQa.response = response;
  action.click(action, host, {});
}, response);

try {
  await mkdir(profile);
  if (native) await mkdir(output, { recursive: true });
  await writeFile(join(profile, 'settings.json'), JSON.stringify({
    appearance: 'night', boothName: 'End Show QA', sharedCatalogEnabled: false, providerCatalogEnabled: false,
    youtubeSearchEnabled: false, desktopUpdateMode: 'off', mobileRoomDiscovery: false, singerScreenEnabled: false,
    autoBumper: false, bumperOnLaunch: false, autoAdvance: false, autoStartQueued: false, masterVolume: 0,
    localControlEnabled: true, localQueueControlEnabled: true, localPlaybackControlEnabled: true,
  }));
  for (const [index, file] of files.entries()) {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i',
      index ? 'color=c=navy:s=320x180:r=10' : 'color=c=black:s=320x180:r=10',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', index ? '180' : '2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file],
    { windowsHide: true, timeout: 30000 });
  }
  const canonicalProfile = await realpath(profile);
  await writeFile(bootstrap, `
const { app, dialog, session, shell } = require('electron');
const { realpathSync } = require('node:fs');
const { join } = require('node:path');
app.setPath('userData', process.env.TPV_END_QA_PROFILE);
app.setAppPath(process.env.TPV_END_QA_REPO);
if (realpathSync(app.getPath('userData')) !== process.env.TPV_END_QA_PROFILE) throw Error('Unsafe End Show QA profile.');
// The disposable bootstrap is launched by the Electron binary, not the installed app launcher.
const version = require(join(process.env.TPV_END_QA_REPO, 'package.json')).version;
app.getVersion = () => version;
globalThis.fetch = async () => { throw Error('External fetch disabled in End Show QA.'); };
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
  const address = new URL(details.url);
  callback({ cancel: ['http:', 'https:', 'ws:', 'wss:'].includes(address.protocol) &&
    !['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname) });
}));
shell.openExternal = async () => {};
globalThis.endShowQa = { confirmations: [], closed: 0, response: 0 };
const showMessageBox = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (options?.title !== 'End Show') return { response: options?.cancelId ?? 0, checkboxChecked: false };
  endShowQa.confirmations.push({ message: options.message, detail: options.detail, buttons: options.buttons,
    defaultId: options.defaultId, cancelId: options.cancelId });
  const result = process.env.TPV_END_QA_NATIVE === '1'
    ? await showMessageBox(...args) : { response: endShowQa.response, checkboxChecked: false };
  endShowQa.closed++;
  return result;
};
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: JSON.parse(process.env.TPV_END_QA_FILES) });
require(process.env.TPV_END_QA_ENTRY);`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TPV_') && key !== 'ELECTRON_RUN_AS_NODE'));
  Object.assign(env, { TPV_END_QA_PROFILE: canonicalProfile, TPV_END_QA_REPO: repo, TPV_END_QA_ENTRY: entry,
    TPV_END_QA_FILES: JSON.stringify(files), TPV_END_QA_NATIVE: native ? '1' : '0',
    APPDATA: join(temp, 'appdata'), LOCALAPPDATA: join(temp, 'localappdata'),
    XDG_CONFIG_HOME: join(temp, 'config'), XDG_DATA_HOME: join(temp, 'data') });
  const launch = () => electron.launch({ executablePath: require('electron'), args: [bootstrap, '--user-data-dir=' + profile,
    '--mute-audio', '--disable-background-networking'], cwd: repo, env });
  phase = 'launch';
  app = await launch();
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  const host = await waitForHostWindow(app);
  const state = () => host.evaluate(() => window.tpv.getState());
  const command = async value => {
    const result = await host.evaluate(value => window.tpv.command(value), value);
    assert.equal(result.ok, true, result.error);
  };
  const play = async () => {
    const result = await host.evaluate(() => window.tpv.playPause());
    assert.equal(result.ok, true, result.error);
  };
  await waitForHostCondition(host, async () => (await window.tpv.getLocalControlStatus()).status === 'ready');
  await host.evaluate(() => window.tpv.importFiles('files'));
  await waitForHostCondition(host, async () => (await window.tpv.imports.status())?.phase === 'completed');
  const library = (await state()).versions;
  assert.equal(library.length, 2);
  const past = library.find(song => /Completed Rehearsal/.test(song.title));
  const current = library.find(song => /Final Rehearsal/.test(song.title));
  assert.ok(past && current);
  await command({ type: 'addSinger', singer: { id: 'qa-host-turn', name: 'QA Singer' } });
  const request = (requestId, versionId) =>
    command({ type: 'request', requestId, versionId, singerId: 'qa-host-turn' });
  await request('completed-turn', past.id);
  await play();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).requests.some(request =>
    request.id === 'completed-turn' && request.status === 'completed'));
  const completed = (await state()).requests.find(request => request.id === 'completed-turn');
  await request('playing-turn', current.id);
  await request('queued-turn', past.id);
  await play();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).playback?.status === 'playing');
  const before = await state();
  assert.equal(before.playback.requestId, 'playing-turn');
  assert.equal((await showStatus()).phase, 'idle');

  phase = 'native menu';
  const top = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(item => item.label));
  assert.ok(top.indexOf('Show') > top.indexOf('Edit') && top.indexOf('Show') + 1 === top.indexOf('View'));
  assert.equal((await runtimeMenu(['Show', 'Manage Show', 'End Show…'])).enabled, true);
  assert.equal((await runtimeMenu(['Show', 'Private-Network Controller', 'Copy Controller URL'])).enabled, false);
  assert.equal((await runtimeMenu(['Show', 'Private-Network Controller', 'View Live Controller'])).enabled, false);
  const controllerStatus = await cli('controller', 'status');
  assert.equal(controllerStatus.code, 0, controllerStatus.stderr);
  assert.deepEqual(JSON.parse(controllerStatus.stdout).result, { available: false });
  for (const action of ['open', 'copy-url']) {
    const blocked = await cli('controller', action);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stdout + blocked.stderr, /unavailable|start the host controller/i);
  }
  if (process.platform === 'win32' || process.platform === 'linux') {
    const find = await runtimeMenu(['Edit', 'Find Song']);
    assert.match(find.accelerator, /^(?:Control|Ctrl)\+F$/);
    assert.equal(find.registerAccelerator, false);
  }
  if (native) {
    nativeHost = await app.evaluate(({ BrowserWindow, screen }) => {
      const host = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('/renderer/'));
      const area = screen.getPrimaryDisplay().workArea;
      host.setBounds({ x: area.x + 20, y: area.y + 20, width: Math.min(1080, area.width - 40), height: Math.min(740, area.height - 40) });
      host.setAlwaysOnTop(true, 'floating');
      host.show(); host.focus();
      return { handle: host.getNativeWindowHandle().readBigUInt64LE().toString(), processId: process.pid };
    });
    if (!playbackOnly) {
      await captureMenu(['Show'], 'show-menu-windows.png', 68);
      await captureMenu(['Edit'], 'show-menu-shortcut-hints-windows.png', 35);
      await captureMenu(['Show', 'Private-Network Controller'], 'show-menu-controller-windows.png', 68);
      await captureMenu(['Show', 'Manage Show'], 'show-menu-manage-show-windows.png', 68);
    }
    await captureMenu(['Playback'], 'show-menu-playback-shortcuts-windows.png', 143);
  }

  phase = 'reject unconfirmed CLI';
  const rejected = await cli('show', 'end');
  assert.equal(rejected.code, 2, rejected.stderr);
  assert.match(rejected.stderr, /--confirm/);
  assert.equal((await state()).revision, before.revision);
  assert.equal((await showStatus()).phase, 'idle');

  phase = 'cancel confirmation';
  await chooseEndShow(0);
  if (native) await capture('dialog', '', 'Cancel');
  await waitForHostCondition(app, () => globalThis.endShowQa.closed === 1);
  const canceled = await state();
  assert.deepEqual(canceled.requests, before.requests);
  assert.deepEqual(canceled.playback, before.playback);
  assert.equal(canceled.revision, before.revision);
  assert.equal(canceled.hostEpoch, before.hostEpoch);

  phase = 'confirm End Show';
  await chooseEndShow(1);
  if (native) await capture('dialog', playbackOnly ? '' : 'end-show-confirmation-windows.png', 'End Show');
  await waitForHostCondition(host, async () => {
    const current = await window.tpv.getState();
    return current.playback === null && current.requests.filter(request => request.status === 'removed').length === 2;
  });
  await waitForHostCondition(app, () => globalThis.endShowQa.closed === 2);
  const end = await state();
  assert.notEqual(end.hostEpoch, canceled.hostEpoch);
  assert.deepEqual(end.versions, before.versions);
  assert.deepEqual(end.singers, before.singers);
  assert.equal(end.stagedRequestId, null);
  assert.deepEqual(end.requests.find(request => request.id === 'completed-turn'), completed);
  const prompts = await app.evaluate(() => globalThis.endShowQa.confirmations);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.deepEqual(prompt.buttons, ['Cancel', 'End Show']);
    assert.equal(prompt.defaultId, 0);
    assert.equal(prompt.cancelId, 0);
    assert.match(prompt.detail, /stop the current song.*clear unfinished requests.*Live Queue.*network singer screens.*library.*performance history/i);
  }
  await verifyEnded(2);
  phase = 'reopen the disposable show';
  await app.close(); app = undefined;
  app = await launch();
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  const reopened = await waitForHostWindow(app);
  const persisted = await reopened.evaluate(() => window.tpv.getState());
  assert.equal(persisted.playback, null);
  assert.deepEqual(persisted.versions, end.versions);
  assert.deepEqual(persisted.singers, end.singers);
  assert.deepEqual(persisted.requests, end.requests);
  phase = 'confirmed CLI End Show';
  await waitForHostCondition(reopened, async () => (await window.tpv.getLocalControlStatus()).status === 'ready');
  const queued = await reopened.evaluate(versionId => window.tpv.command({
    type: 'request', requestId: 'cli-confirmed-turn', versionId, singerId: 'qa-host-turn',
  }), current.id);
  assert.equal(queued.ok, true, queued.error);
  const accepted = await cli('show', 'end', '--confirm');
  assert.equal(accepted.code, 0, accepted.stderr);
  const receipt = JSON.parse(accepted.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.result.requestsCleared, 1);
  await verifyEnded(1);
  const cliEnded = await reopened.evaluate(() => window.tpv.getState());
  assert.equal(cliEnded.requests.find(request => request.id === 'cli-confirmed-turn')?.status, 'removed');
  assert.deepEqual(cliEnded.requests.find(request => request.id === 'completed-turn'), completed);
  assert.deepEqual(cliEnded.versions, library);
  console.log(JSON.stringify({ cancelUnchanged: true, unconfirmedCliRejected: true, clearedRequests: 2,
    playbackStopped: true, libraryPreserved: true, completedHistoryPreserved: true,
    reopenedSuccessfully: true, confirmedCliEndedShow: true, screenshots: shotNames }, null, 2));
} catch (error) {
  console.error('End Show rehearsal failed during ' + phase + '.');
  throw error;
} finally {
  await app?.close().catch(() => {});
  const actual = await realpath(temp);
  if (dirname(actual) !== root || !actual.startsWith(root + sep) || !actual.split(sep).at(-1)?.startsWith('tpv-end-show-menu-'))
    throw Error('Unsafe End Show QA cleanup path.');
  await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
