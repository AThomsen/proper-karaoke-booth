// Isolated, muted synthetic media test. Run after building: node scripts/timeline-smoke.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { waitForHostWindow } from './wait-for-host-window.mjs';
const repo = await realpath(resolve('.'));
const require = createRequire(join(repo, 'package.json'));
const { _electron: electron } = require('playwright-core');
const tempRoot = await realpath(tmpdir()), temp = await mkdtemp(join(tempRoot, 'tpv-timeline-qa-'));
const profile = join(temp, 'profile'); await mkdir(profile);
await writeFile(join(profile, 'settings.json'), JSON.stringify({ settingsVersion: 2, librarySourceFilters: ['local'], sharedCatalogEnabled: false, autoStartQueued: false, autoAdvance: false, autoBumper: false, bumperOnLaunch: false }));
const canonicalProfile = await realpath(profile), fixture = join(temp, 'Synthetic Artist - Timeline.mp4');
const bootstrap = join(temp, 'bootstrap.cjs');
await writeFile(bootstrap, `const { app } = require('electron'); const fs = require('node:fs'); app.setPath('userData', process.env.TPV_QA_PROFILE); app.setAppPath(process.env.TPV_QA_REPO); if (fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(process.env.TPV_QA_PROFILE)) throw Error('Unsafe profile'); globalThis.fetch = async () => new Response('QA offline', { status: 503 }); require(process.env.TPV_QA_ENTRY);`);
const env = { ...process.env, TPV_QA_PROFILE: canonicalProfile, TPV_QA_REPO: repo, TPV_QA_ENTRY: await realpath(join(repo, 'dist/main/index.cjs')), APPDATA: join(temp, 'appdata'), LOCALAPPDATA: join(temp, 'localappdata'), XDG_CONFIG_HOME: join(temp, 'xdg-config'), XDG_DATA_HOME: join(temp, 'xdg-data') };
delete env.ELECTRON_RUN_AS_NODE;
const args = [bootstrap, `--user-data-dir=${canonicalProfile}`, '--mute-audio'];
if (process.env.TPV_TEST_NO_SANDBOX === '1') args.push('--no-sandbox');
let app;
const launch = async () => {
  app = await electron.launch({ executablePath: require('electron'), args, env, cwd: repo, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }); });
  const host = await waitForHostWindow(app);
  await host.waitForFunction(() => !!window.tpv?.importFiles);
  return host;
};
const singerWindow = async host => {
  await host.evaluate(() => window.tpv.openDisplay());
  for (let attempt = 0; attempt < 300; attempt++) {
    const display = app.windows().find(window => window.url().includes('/display/index.html'));
    if (display) return display;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('The Singer Display did not load.');
};
try {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=10:d=150', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=150', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', fixture], { stdio: 'pipe' });
  let host = await launch();
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, fixture);
  await host.evaluate(() => window.tpv.importFiles('files'));
  await host.getByRole('listbox', { name: 'Songs' }).getByRole('option').first().waitFor();
  await host.evaluate(async () => {
    const version = (await window.tpv.getState()).versions[0];
    for (const command of [{ type: 'addSinger', singer: { id: 'timeline-singer', name: 'Timeline Singer' } }, { type: 'request', requestId: 'timeline-request', singerId: 'timeline-singer', versionId: version.id }]) {
      const result = await window.tpv.command(command); if (!result.ok) throw Error(result.error);
    }
    if (!(await window.tpv.getState()).stagedRequestId) {
      const staged = await window.tpv.command({ type: 'stage' }); if (!staged.ok) throw Error(staged.error);
    }
  });
  let display = await singerWindow(host);
  await display.locator('#video').waitFor({ state: 'attached' });
  assert.equal((await host.evaluate(() => window.tpv.command({ type: 'start', generationId: crypto.randomUUID() }))).ok, true);
  await display.waitForFunction(() => { const video = document.querySelector('#video'); return video && !video.paused && video.currentTime > .1; });
  const playingGeneration = (await host.evaluate(() => window.tpv.getState())).playback.generationId;
  assert.equal((await host.evaluate(input => window.tpv.seek(input), { generation: playingGeneration, position: 8 })).ok, true);
  assert.equal(await display.locator('#video').evaluate(video => video.paused), false, 'Seek must preserve playing state');
  assert.equal((await host.evaluate(() => window.tpv.command({ type: 'pause' }))).ok, true);
  await display.waitForFunction(() => document.querySelector('#video').paused);
  const generation = (await host.evaluate(() => window.tpv.getState())).playback.generationId;
  assert.equal((await host.evaluate(input => window.tpv.seek(input), { generation, position: 24 })).ok, true);
  await display.waitForFunction(() => Math.abs(document.querySelector('#video').currentTime - 24) < .3);
  assert.equal(await display.locator('#video').evaluate(video => video.paused), true, 'Seek must not start a paused track');
  await host.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
  await display.waitForFunction(() => Math.abs(document.querySelector('#video').currentTime - 34) < .3);
  await host.getByRole('button', { name: 'Rewind 10 seconds', exact: true }).click();
  await display.waitForFunction(() => Math.abs(document.querySelector('#video').currentTime - 24) < .3);
  const slider = host.getByRole('slider', { name: 'Playback position', exact: true });
  const waitPosition = position => host.waitForFunction(async target => {
    const timeline = await window.tpv.getTimeline();
    return !timeline.seeking && Math.abs(timeline.position - target) < .06;
  }, position);
  const focusWorkspace = page => page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus();
  });
  await focusWorkspace(host);
  await host.keyboard.press('ArrowRight');
  await waitPosition(34);
  await host.keyboard.press('ArrowLeft');
  await waitPosition(24);
  await host.keyboard.press('Control+ArrowRight');
  await waitPosition(84);
  await host.keyboard.press('Control+ArrowLeft');
  await waitPosition(24);
  await focusWorkspace(display);
  await display.keyboard.press('Control+ArrowRight');
  await waitPosition(84);
  await display.keyboard.press('ArrowLeft');
  await waitPosition(74);
  await display.keyboard.press('Control+ArrowLeft');
  await waitPosition(14);
  await display.keyboard.press('ArrowRight');
  await waitPosition(24);
  const playButton = host.getByRole('button', { name: 'Play/Pause', exact: true });
  await playButton.focus();
  await host.keyboard.press('ArrowRight');
  await waitPosition(34);
  await host.keyboard.press('ArrowLeft');
  await waitPosition(24);
  const search = host.getByRole('searchbox', { name: 'Search library' });
  await search.fill('Synthetic Artist');
  await search.press('End');
  await search.press('ArrowLeft');
  assert.equal(await search.evaluate(field => field.selectionStart), 'Synthetic Artist'.length - 1);
  await search.press('Control+ArrowLeft');
  await waitPosition(24);
  await slider.focus();
  await slider.press('ArrowRight');
  await waitPosition(24.1);
  assert.equal(await display.locator('#video').evaluate(video => video.paused), true, 'Keyboard seeks must not resume a paused performance');
  const box = await slider.boundingBox();
  await host.mouse.move(box.x + box.width * .4, box.y + box.height / 2);
  await host.mouse.down(); await host.mouse.move(box.x + box.width * .7, box.y + box.height / 2); await host.mouse.up();
  await display.waitForFunction(() => { const video = document.querySelector('#video'); return video.currentTime > 102 && video.currentTime < 108 && video.paused; });
  let acknowledged;
  for (let attempt = 0; attempt < 100; attempt++) {
    acknowledged = await host.evaluate(() => window.tpv.getTimeline());
    if (!acknowledged.seeking && acknowledged.position > 102 && acknowledged.position < 108) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(!acknowledged.seeking && acknowledged.position > 102 && acknowledged.position < 108, 'Drag seek must be acknowledged and checkpointed.');
  const savedPosition = acknowledged.position;
  assert.equal((await host.evaluate(input => window.tpv.seek(input), { generation: 'stale', position: 10 })).ok, false);
  await app.close(); app = undefined;
  host = await launch();
  await host.waitForFunction(() => !!window.tpv);
  assert.equal((await host.evaluate(() => window.tpv.getState())).playback?.status, 'paused');
  display = await singerWindow(host);
  await display.waitForFunction(position => { const video = document.querySelector('#video'); return video?.paused && Math.abs(video.currentTime - position) < .3; }, savedPosition);
  assert.equal((await host.evaluate(() => window.tpv.getState())).requests[0].status, 'playing');
  await host.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal(await host.getByRole('slider', { name: 'Playback position', exact: true }).isDisabled(), true);
  const sendMediaKey = ({ key, command }) => app.evaluate(({ BrowserWindow }, { key, command }) => {
    const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL().includes('/renderer/'));
    if (!window) throw Error('No host window in media command test');
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    if (process.platform === 'win32') window.emit('app-command', event, command);
    else window.webContents.emit('before-input-event', event, { type: 'keyDown', key, code: key });
    return event.prevented;
  }, { key, command });
  await host.evaluate(() => window.tpv.saveSettings({ masterVolume: .6 }));
  for (const [key, command, expected] of [
    ['AudioVolumeMute', 'volume-mute', 0],
    ['AudioVolumeMute', 'volume-mute', .6],
    ['AudioVolumeDown', 'volume-down', .55],
    ['AudioVolumeUp', 'volume-up', .6],
  ]) {
    assert.equal(await sendMediaKey({ key, command }), true);
    await host.waitForFunction(async expected => (await window.tpv.getSettings()).settings.masterVolume === expected, expected);
  }
  assert.equal((await host.evaluate(() => window.tpv.playPause())).ok, true);
  await host.waitForFunction(async () => (await window.tpv.getState()).playback?.status === 'playing');
  assert.equal(await sendMediaKey({ key: 'MediaPlayPause', command: 'media-play-pause' }), true);
  await host.waitForFunction(async () => (await window.tpv.getState()).playback?.status === 'paused');
  assert.equal(await sendMediaKey({ key: 'MediaTrackPrevious', command: 'media-previoustrack' }), true);
  await host.waitForFunction(async () => (await window.tpv.getState()).playback?.status === 'playing');
  await host.evaluate(() => {
    window.skipPrompts = 0;
    window.confirm = () => { window.skipPrompts++; return false; };
  });
  await host.getByRole('button', { name: 'Skip', exact: true }).click();
  assert.equal(await host.evaluate(() => window.skipPrompts), 1, 'The regular Skip button must confirm');
  assert.equal(await sendMediaKey({ key: 'MediaTrackNext', command: 'media-nexttrack' }), true);
  await host.waitForFunction(async () => (await window.tpv.getState()).requests[0].status === 'skipped');
  assert.equal(await host.evaluate(() => window.skipPrompts), 1, 'A hardware media command must not show the Skip confirmation');
  console.log('Timeline drag, host and singer arrows, focus reservation, paused seeking, generation rejection, restore and simulated platform media commands passed with isolated muted synthetic media.');
} finally {
  if (app) await app.close();
  if (temp.startsWith(tempRoot + sep) && await realpath(temp) === temp) await rm(temp, { recursive: true, force: true });
}
