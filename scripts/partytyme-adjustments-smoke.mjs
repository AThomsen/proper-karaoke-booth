// Run after npm run build. Only generated video and mocked network responses.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { waitForHostCondition } from './wait-for-host-condition.mjs';
import { waitForHostWindow } from './wait-for-host-window.mjs';

const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright-core');
const root = await realpath(tmpdir());
const dir = await mkdtemp(join(root, 'tpv-party-adjustments-'));
const profile = join(dir, 'profile'), bootstrap = join(dir, 'bootstrap.cjs');
const repo = await realpath('.');
let app;
try {
  await mkdir(profile, { mode: 0o700 });
  await writeFile(join(dir, 'fixture.txt'), 'fixture:disposable', { mode: 0o600 });
  await writeFile(join(profile, 'settings.json'), JSON.stringify({
    boothName: 'Test booth', hostHandle: 'party-fixture', hostSetupPending: false,
    autoAdvance: false, autoStartQueued: false, autoBumper: false, bumperOnLaunch: false,
    desktopUpdateMode: 'off', sharedCatalogEnabled: false, providerCatalogEnabled: false,
    youtubeSearchEnabled: false, singerScreenEnabled: false, localControlEnabled: false, masterVolume: 0.7,
  }));
  const video = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=480x270:r=24:d=60',
    '-f','lavfi','-i','sine=frequency=440:duration=60','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',
    '-movflags','faststart',join(dir,'fixture.mp4')], { timeout: 60000, windowsHide: true });
  assert.equal(video.status, 0, 'FFmpeg could not create the test video.');
  await writeFile(bootstrap, `const { app, dialog, session } = require('electron');
const fs = require('node:fs'), path = require('node:path');
app.setPath('userData', process.env.TPV_TEST_PROFILE);
app.setAppPath(process.env.TPV_TEST_ROOT);
if (fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(path.join(__dirname, 'profile'))) throw Error('Unsafe profile');
app.getVersion = () => require(path.join(process.env.TPV_TEST_ROOT, 'package.json')).version;
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest(
  { urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true })));
dialog.showOpenDialog = async (_, options) => options?.title?.includes('Party Tyme')
  ? { canceled: false, filePaths: [path.join(__dirname, 'fixture.txt')] } : { canceled: true, filePaths: [] };
dialog.showMessageBox = async () => ({response:0});
const media = 'https://cdnapisec.kaltura.com/p/513551/sp/51355100/playManifest/entryId/1_track/format/url/protocol/https/flavorIds/1_video/a.mp4';
const api = 'https://api-ott.partytymestreaming.com';
globalThis.qaChecks = 0;
globalThis.fetch = async input => {
  const url = String(input), json = data => Response.json(data);
  if (url === 'https://www.partytymestreaming.com/') return new Response(
    '<script data-drupal-selector="drupal-settings-json">' + JSON.stringify({codesbasePublic:{options:{api,version:'12.0',cs_auth_token:'test'}}}) + '</script>');
  if (url === api + '/authenticate') return json({auth_token:'synthetic-only'});
  if (url === api + '/getconfiguration') return json({objects:[{type:'user',user_permission:'UR,PR'}]});
  if (url === api + '/search') return json({objects:[{type:'video',id:'34567',name:'Signal Test',duration:60,drm:'false',short_description:'Made Popular By Test Artist'}]});
  if (url.startsWith(api + '/embeddedVideoPlayer?')) {
    globalThis.qaChecks++;
    return new Response("playerSources.progressive = [{ url: '" + media + "', mimetype: 'video/mp4' }];");
  }
  if (url === media) return new Response(fs.readFileSync(path.join(__dirname, 'fixture.mp4')), { headers:{'content-type':'video/mp4'} });
  throw Error('External networking disabled in this rehearsal.');
};
require(path.join(process.env.TPV_TEST_ROOT, 'dist/main/index.cjs'));`);
  const env = { ...process.env, TPV_TEST_PROFILE: await realpath(profile), TPV_TEST_ROOT: repo,
    APPDATA: join(dir, 'appdata'), LOCALAPPDATA: join(dir, 'localappdata'),
    XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data') };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: require('electron'), args: [bootstrap, '--user-data-dir=' + profile, '--mute-audio'], cwd:repo, env });
  const host = await waitForHostWindow(app);
  await waitForHostCondition(host, () => !!window.tpv?.partyTyme);
  const account = await host.evaluate(() => window.tpv.partyTyme.signIn());
  assert.equal(account.state, 'connected');
  assert.equal(account.premium, true);
  await host.getByRole('searchbox', {name:'Search library', exact:true}).fill('Signal Test');
  const row = host.locator('[data-provider="partytyme"]').filter({ hasText:'Signal Test' }).first();
  await row.click({button:'right', timeout:15000});
  await host.getByRole('menuitem',{name:'Add to Queue',exact:true}).click();
  const dialog = host.getByRole('dialog',{name:'Add to Queue'});
  await dialog.getByLabel('Key (semitones)').fill('-6');
  await dialog.getByLabel('Tempo (%)').fill('110');
  const output = join(repo,'release','party');
  await mkdir(output, {recursive:true});
  const hostWindow = await app.browserWindow(host);
  const originalSize = await hostWindow.evaluate(win => win.getContentSize());
  const compactShot = async filename => {
    const png = await hostWindow.evaluate(async win => (await win.capturePage()).toPNG().toString('base64'));
    const bytes = Buffer.from(png,'base64');
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [780,600]);
    await writeFile(join(output,filename),bytes);
  };
  const resize = async compact => {
    await hostWindow.evaluate((win, {compact, originalSize}) => {
      win.setContentSize(...(compact ? [780,600] : originalSize));
      win.webContents.setZoomFactor(compact ? 1.4 : 1);
    }, {compact, originalSize});
    await host.waitForFunction(small => Math.abs(innerWidth - small.width / small.zoom) < 3,
      {width:compact ? 780 : originalSize[0],zoom:compact ? 1.4 : 1});
  };
  const submit = dialog.getByRole('button',{name:'Add to Queue',exact:true});
  await host.mouse.move(10,10);
  await host.screenshot({path:join(output,'party-tyme-queue-adjustments.png')});
  await resize(true);
  await submit.click({trial:true});
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await compactShot('party-tyme-queue-compact.png');
  await submit.click();
  await dialog.waitFor({state:'hidden'});
  await resize(false);
  await waitForHostCondition(host, async () => (await window.tpv.partyTyme.preparations()).some(p => p.phase === 'ready'));
  const state = await host.evaluate(() => window.tpv.getState());
  assert.equal(state.versions.find(v => v.id === state.requests[0].versionId).source.provider,'partytyme');
  assert.deepEqual(state.requests[0].adjustments, { key:-6, tempo:110 });
  await host.evaluate(() => window.tpv.openDisplay());
  await waitForHostCondition(host, async () => !!(await window.tpv.getState()).stagedRequestId);
  const display = app.windows().find(p => p.url().includes('/display/index.html'));
  assert.ok(display);
  await display.evaluate(() => {
    const NativeWorklet = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends NativeWorklet {
      constructor(context, ...args) {
        super(context, ...args);
        const analyser = context.createAnalyser();
        analyser.fftSize = 8192;
        this.connect(analyser);
        window.qaPitchAnalyser = analyser;
      }
    };
  });
  assert.equal((await host.evaluate(() => window.tpv.playPause())).ok,true);
  const check = async (key, tempo) => {
    await waitForHostCondition(host, async ({key,tempo}) => {
      const s = await window.tpv.trackAdjustments.get();
      return s.tempo.state === 'ready' && s.tempo.value === tempo && s.key.state === 'ready' && s.key.value === key;
    }, { key, tempo });
    await display.waitForFunction(({ hz, rate }) => {
      const video = document.querySelector('#video'), analyser = window.qaPitchAnalyser;
      if (!analyser || video.paused || video.playbackRate !== rate || video.currentTime < 0.4) return false;
      const db = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(db);
      const peak = Math.max(...db);
      return peak > -60 && Math.abs(db.indexOf(peak) * analyser.context.sampleRate / analyser.fftSize - hz) < 26;
    }, {hz:440 * 2 ** (key / 12), rate:tempo / 100}, { timeout:10000 });
  };
  await check(-6,110);
  const transient = host.locator('.host-notices .host-notice__dismiss').first();
  if (await transient.isVisible()) await transient.click();
  await host.locator('.track-adjust-trigger').click();
  const controls = host.locator('.track-adjust-number input');
  await controls.first().fill('6');
  await controls.first().press('Enter');
  await check(6,110);
  await controls.last().fill('90');
  await controls.last().press('Enter');
  await check(6,90);
  await host.mouse.move(10,10);
  const speed = await display.evaluate(async () => {
    const video = document.querySelector('#video');
    const from = video.currentTime, start = performance.now();
    await new Promise(resolve => setTimeout(resolve, 2000));
    return 1000 * (video.currentTime - from) / (performance.now() - start);
  });
  assert.ok(Math.abs(speed - .9) < .08, 'Expected 90% video speed, measured ' + speed);
  await host.screenshot({path:join(output,'party-tyme-live-adjustments.png')});
  await resize(true);
  const close = host.getByRole('button', { name:'Close Key and Tempo', exact:true });
  await close.click({trial:true,timeout:5000});
  await host.mouse.move(10,10);
  await compactShot('party-tyme-live-compact.png');
  await close.click();
  await controls.first().waitFor({state:'hidden'});
  assert.ok(await app.evaluate(() => globalThis.qaChecks >= 2));
  await host.evaluate(() => window.tpv.partyTyme.signOut());
  await waitForHostCondition(host, async () => (await window.tpv.getState()).playback?.status === 'paused');
  console.log('PASS Party Tyme fixture, queued -6 at 110%, live +6 at 110% and 90%, measured output pitch and video speed, sign-out pause.');
} finally {
  if (app) await app.close().catch(() => {});
  const actual = await realpath(dir);
  if (dirname(actual) !== root || !basename(actual).startsWith('tpv-party-adjustments-')) throw Error('Unsafe fixture cleanup');
  await rm(actual, {recursive:true,force:true,maxRetries:8,retryDelay:250});
}
