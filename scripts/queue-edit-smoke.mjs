import { waitForHostCondition } from './wait-for-host-condition.mjs';
// Run after building: node scripts/queue-edit-smoke.mjs
// Initializes a disposable show, closes it, then seeds synthetic history before reopening.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const repo = await realpath(resolve('.'));
const requireFromRepo = createRequire(join(repo, 'package.json'));
const { _electron: electron } = requireFromRepo('playwright-core');
const executablePath = requireFromRepo('electron');
const tempRoot = await realpath(tmpdir());
const temp = await mkdtemp(join(tempRoot, 'tpv-queue-edit-qa-'));
const profile = join(temp, 'profile');
await mkdir(profile);
const canonicalProfile = await realpath(profile);
const bootstrap = join(temp, 'bootstrap.cjs');
await writeFile(bootstrap, `const { app, session } = require('electron');\nconst fs = require('node:fs');\napp.setPath('userData', process.env.TPV_QA_PROFILE);\napp.getVersion = () => ${JSON.stringify(requireFromRepo('./package.json').version)};\nif (fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(process.env.TPV_QA_PROFILE)) throw new Error('Unsafe profile');\nglobalThis.fetch = async () => { throw new Error('External networking is disabled for the queue rehearsal.'); };\napp.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true })));\nrequire(process.env.TPV_QA_ENTRY);\n`);
await writeFile(join(profile, 'settings.json'), JSON.stringify({ librarySourceFilters: ['local'], bumperOnLaunch: false, sharedCatalogEnabled: false,
  providerCatalogEnabled: false, youtubeSearchEnabled: false, singerScreenEnabled: false }));
const env = { ...process.env, TPV_QA_PROFILE: canonicalProfile, TPV_QA_ENTRY: await realpath(join(repo, 'dist/main/index.cjs')),
  XDG_CONFIG_HOME: join(temp, 'xdg-config'), XDG_DATA_HOME: join(temp, 'xdg-data'),
  APPDATA: join(temp, 'appdata'), LOCALAPPDATA: join(temp, 'localappdata') };
delete env.ELECTRON_RUN_AS_NODE;
const args = [bootstrap, `--user-data-dir=${canonicalProfile}`, '--mute-audio'];
if (process.env.TPV_TEST_NO_SANDBOX === '1') args.push('--no-sandbox');
let app;
async function hostWindow(application) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const page = application.windows().find(window => /\/renderer\/index\.html$/.test(window.url().replaceAll('\\', '/')));
    if (page) { await page.waitForFunction(() => !!window.tpv); return page; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('The host window did not load; a hidden singer renderer is not the host.');
}
try {
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  await hostWindow(app);
  await app.close(); app = undefined;
  const db = new DatabaseSync(join(profile, 'show.sqlite'));
  try {
    const state = JSON.parse(db.prepare('SELECT value FROM show_state WHERE id = 1').get().value);
    state.versions = [{ id: 'v1', title: 'First song', artist: 'One', rating: 'clean' }, { id: 'v2', title: 'Replacement song', artist: 'Two', rating: 'clean' },
      { id: 'missing-media', title: 'Missing song', artist: 'Three', rating: 'clean' }];
    const saveMedia = db.prepare('INSERT INTO media (id, path, fingerprint) VALUES (?, ?, ?)');
    for (const [id, color] of [['v1', 'blue'], ['v2', 'red']]) {
      const path = join(temp, `${id}.mp4`);
      const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=25`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
        '-t', '60', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', path], { windowsHide: true });
      assert.equal(made.status, 0, made.stderr?.toString());
      saveMedia.run(id, path, createHash('sha256').update(await readFile(path)).digest('hex'));
    }
    saveMedia.run('missing-media', join(temp, 'never-created.mp4'), 'unused');
    state.singers = [{ id: 'a', name: 'Alex' }, { id: 'b', name: 'Ben' }, { id: 'c', name: 'Casey' }];
    state.requests = state.singers.map((singer, index) => ({ id: singer.id + '1', singerId: singer.id, versionId: 'v1', status: 'accepted', round: 1, order: index + 1 }));
    if (['stall','preparation'].includes(process.env.KARABOOTH_SUPPORT_QA)) {
      state.requests.push({id:'next',singerId:null,versionId:'v2',status:'accepted',round:2,order:4});
      if (process.env.KARABOOTH_SUPPORT_QA === 'preparation') {
        const invalid=Buffer.from('this is not a complete video');
        await writeFile(join(temp,'v1.mp4'),invalid);
        db.prepare('UPDATE media SET fingerprint=? WHERE id=?').run(createHash('sha256').update(invalid).digest('hex'),'v1');
      }
    }
    state.nextOrder = state.requests.length+1;
    db.prepare('UPDATE show_state SET value = ? WHERE id = 1').run(JSON.stringify(state));
  } finally { db.close(); }
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  let host = await hostWindow(app);
  let queue = host.locator('[data-queue-list]');
  await waitForHostCondition(host, async () => (await window.tpv.getState()).stagedRequestId === 'a1');
  assert.equal((await host.evaluate(() => window.tpv.getState())).playback, null, 'Preparing the queue at launch must never start a performance.');
  const failure = process.env.KARABOOTH_SUPPORT_QA;
  if (failure === 'stall' || failure === 'preparation') {
    const result = await host.evaluate(() => window.tpv.playPause());
    if (failure === 'stall') {
      assert.equal(result.ok,true);
      await waitForHostCondition(host,async () => (await window.tpv.getTimeline()).position > 0.4);
      const display = app.windows().find(window => window.url().includes('/display/index.html'));
      await display.locator('#video').evaluate(video => {
        // Freeze the decoder clock only. The host still expects a playing generation.
        const position = video.currentTime;
        Object.defineProperty(video,'currentTime',{configurable:true,get:()=>position,set:()=>{}});
        video.addEventListener('emptied',()=>delete video.currentTime,{once:true});
      });
    }
    await waitForHostCondition(host,async () => (await window.tpv.getState()).playback?.requestId === 'next',undefined,
      {timeout:failure === 'stall' ? 46000 : 8000, polling:250}).catch(async error=>{
      const state = await host.evaluate(()=>window.tpv.getState());
      console.error(result, state.requests.map(x=>[x.id,x.status,!!x.playbackDeferredAt]),state.invalidTracks?.length);
      throw error;
    });
    const after = await host.evaluate(() => window.tpv.getState());
    assert.ok(after.requests.slice(0,3).every(r => r.status === 'removed'));
    assert.equal(after.invalidTracks.length,1);
    assert.equal(after.invalidTracks[0].reason,failure);
    const rows=await host.evaluate(()=>window.tpv.incidentAction({operation:'incidents.list',page:0}));
    assert.equal(rows.filter(r => r.category===failure && r.track_details?.version_id==='v1').length,1);
    assert.equal((await host.evaluate(()=>window.tpv.playPause())).ok,true);
    const alert = host.getByRole('button',{ name:'View Incident Logs',exact:true });
    await alert.click({trial:true});
    await host.screenshot({ path:join(repo,'release/party','incident-'+failure+'-notice.png') });
    await alert.click();
    await host.getByRole('dialog',{name:'Incident Logs'}).waitFor();
    await host.getByRole('button',{name:'Close',exact:true}).click();
    console.log('PASS',failure,'removed failed turns, isolated one recording, persisted one incident and continued to the next song.');
  } else if (failure) {
    const output = join(repo, 'release/party');
    await mkdir(output, { recursive: true });
    const menu = async label => app.evaluate(({ Menu }, label) => {
      function find(items) {
        for (const item of items) {
          if (item.label === label) return item;
          if (item.submenu) { const result = find(item.submenu.items); if (result) return result; }
        }
      }
      const item = find(Menu.getApplicationMenu().items);
      if (!item?.enabled) throw new Error(label + ' unavailable');
      item.click();
    }, label);
    const compact = async (panel, name) => {
      const window = await app.browserWindow(host);
      const [w,h] = await window.evaluate(win => win.getContentSize());
      await window.evaluate(win => { win.setContentSize(780, 600); win.webContents.setZoomFactor(1.4); });
      const button = panel.getByRole('button', { name: 'Close', exact: true });
      await button.click({ trial: true });
      await panel.locator('.support-body').evaluate(element => { element.scrollTop = element.scrollHeight; });
      const bounds = await panel.evaluate(el => {
        const box = el.getBoundingClientRect();
        return [box.left, box.top, innerWidth - box.right, innerHeight - box.bottom];
      });
      assert.ok(bounds.every(value => value >= -1), JSON.stringify(bounds));
      const data = await window.evaluate(async win => (await win.capturePage()).toPNG().toString('base64'));
      await writeFile(join(output, name + '-compact.png'),Buffer.from(data,'base64'));
      await button.click({ trial: true });
      await window.evaluate((win, [w,h]) => { win.webContents.setZoomFactor(1); win.setContentSize(w,h); }, [w,h]);
      await window.dispose();
    };
    await menu('Show Incident Logs');
    const incident = host.getByRole('dialog', { name: 'Incident Logs' });
    await incident.getByRole('button', { name: 'Add Incident' }).click();
    await incident.getByLabel('Incident name').fill('Singer display paused');
    await incident.getByLabel('What happened?').fill('The stage display froze during the sound check.');
    await incident.getByRole('button', { name: 'Save Incident' }).click();
    await incident.getByText('Details and feedback').first().click();
    await incident.getByLabel('Private feedback').fill('The preview recovered after reopening the display.');
    await incident.getByText('Save Feedback').click();
    await host.screenshot({ path: join(output, 'incident-logs-night.png') });
    await compact(incident, 'incident-logs');
    await incident.getByRole('button', { name: 'Close', exact: true }).click();
    await menu('Invalid Tracks');
    const invalid = host.getByRole('dialog', { name: 'Invalid Tracks' });
    await invalid.getByLabel('Recording and source').selectOption('v1');
    await invalid.getByText('Mark Invalid', { exact: true }).click();
    await invalid.getByText('Restore to Search').waitFor();
    await host.screenshot({ path: join(output, 'invalid-tracks-night.png') });
    await compact(invalid, 'invalid-tracks');
    const after = await host.evaluate(() => window.tpv.getState());
    assert.ok(after.requests.every(r => r.status === 'removed'));
    assert.equal(after.invalidTracks?.length, 1);
    await invalid.getByText('Restore to Search').click();
    await waitForHostCondition(host, async () => (await window.tpv.getState()).invalidTracks?.length === 0);
    await invalid.getByRole('button', { name: 'Close', exact: true }).click();
    await app.close(); app = undefined;
    const audit = new DatabaseSync(join(profile, 'incidents.sqlite'), { readOnly: true });
    try {
      assert.equal(audit.prepare('SELECT user_feedback FROM incidents WHERE category=?').get('manual').user_feedback,
        'The preview recovered after reopening the display.');
    } finally { audit.close(); }
    console.log('PASS: native menu, manual incident, persistent feedback, invalid recording, three removals and restore.');
  } else {
  await host.waitForFunction(() => Array.from(document.querySelectorAll('[data-queue-list] strong')).map(e => e.textContent).join(',') === 'Alex,Ben,Casey');
  assert.equal(await queue.getByText('Next in queue', { exact: true }).count(), 1);
  assert.equal(await queue.getByText(/locked/i).count(), 0);
  await queue.getByText('Alex', { exact: true }).click();
  await host.getByRole('button', { name: 'Move Down', exact: true }).click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).stagedRequestId === 'b1');
  await host.waitForFunction(() => Array.from(document.querySelectorAll('[data-queue-list] strong')).map(e => e.textContent).join(',') === 'Ben,Alex,Casey');
  await queue.getByText('Alex', { exact: true }).click();
  await host.getByRole('button', { name: 'Move Up', exact: true }).click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).stagedRequestId === 'a1');
  assert.equal((await host.evaluate(() => window.tpv.getState())).playback, null, 'Changing the next song must never start playback.');
  await queue.getByText('Casey', { exact: true }).click();
  assert.match(await host.locator('.rotation__next-card').textContent(), /Alex/);
  assert.doesNotMatch(await host.locator('.rotation__next-card').textContent(), /Casey/);
  await host.getByRole('button', { name: 'Move Up', exact: true }).click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).manualQueueOrder?.[1] === 'c1');
  await host.waitForFunction(() => Array.from(document.querySelectorAll('[data-queue-list] strong')).map(e => e.textContent).join(',') === 'Alex,Casey,Ben');
  assert.deepEqual(await queue.locator('strong').allTextContents(), ['Alex', 'Casey', 'Ben']);
  const queueEvidence = join(repo, 'release/host-queue-scroll');
  await mkdir(queueEvidence, { recursive: true });
  const alertOpener = host.getByRole('button', { name: 'DJ Direct Alerts', exact: true });
  await host.mouse.move(8, 8);
  await alertOpener.focus();
  await host.getByRole('tooltip').filter({ hasText: 'Send a message to one singer or everyone currently joined to your rooms.' }).waitFor();
  await host.screenshot({ path: join(queueEvidence, 'host-dj-direct-alert-toolbar.png') });
  await host.keyboard.press('Escape');
  const rows = queue.locator('[data-queue-row]');
  await rows.first().press('End');
  await rows.last().and(host.locator(':focus')).waitFor();
  await rows.last().press('ArrowUp');
  await rows.nth(1).and(host.locator(':focus')).waitFor();
  const trackTitle = rows.last().getByRole('button', { name: 'First song', exact: true });
  await trackTitle.press('Enter');
  const details = host.getByRole('dialog', { name: 'First song', exact: true });
  await details.waitFor();
  await host.screenshot({ path: join(queueEvidence, 'host-queue-track-details.png') });
  await host.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  await trackTitle.and(host.locator(':focus')).waitFor();
  await trackTitle.press('Enter');
  await details.getByRole('button', { name: 'Add to Queue', exact: true }).click();
  const addRequest = host.getByRole('dialog', { name: 'Add to Queue', exact: true });
  await addRequest.waitFor();
  await addRequest.getByRole('button', { name: 'Cancel', exact: true }).click();

  const window = await app.browserWindow(host);
  const initialGeometry = await window.evaluate(win => ({ size: win.getContentSize(), zoom: win.webContents.getZoomFactor() }));
  const initialAppearance = await host.evaluate(async () => (await window.tpv.getSettings()).settings.appearance);
  try {
    for (const { width, height, zoom, appearance } of [
      { width: 1080, height: 600, zoom: 1, appearance: 'day' },
      { width: 780, height: 600, zoom: 1.4, appearance: 'night' },
    ]) {
      await host.evaluate(appearance => window.tpv.saveSettings({ appearance }), appearance);
      await window.evaluate((win, { width, height, zoom }) => {
        win.setContentSize(width, height);
        win.webContents.setZoomFactor(zoom);
      }, { width, height, zoom });
      await waitForHostCondition(host, ({ width, height, zoom, appearance }) =>
        Math.abs(innerWidth - width / zoom) < 3 && Math.abs(innerHeight - height / zoom) < 3 &&
        document.documentElement.dataset.theme === appearance, { width, height, zoom, appearance });
      const layout = await queue.evaluate(element => {
        const list = element.querySelector('.rotation__list');
        const body = element.closest('.rotation__body');
        const outer = body?.closest('.rotation');
        return {
          listScroll: list.scrollHeight - list.clientHeight,
          bodyScroll: getComputedStyle(body).overflowY === 'auto' ? body.scrollHeight - body.clientHeight : 0,
          outerScroll: outer.scrollHeight - outer.clientHeight,
          scrollerHeight: getComputedStyle(body).overflowY === 'auto' ? body.clientHeight : outer.clientHeight,
        };
      });
      assert.ok(layout.listScroll <= 1 && layout.scrollerHeight >= 94, JSON.stringify(layout));
      assert.ok(layout.bodyScroll <= 1 || layout.outerScroll <= 1, JSON.stringify(layout));
      await queue.getByText('Ben', { exact: true }).click();
      const move = host.getByRole('button', { name: 'Move Up', exact: true });
      await move.click({ trial: true });
      await host.getByRole('checkbox', { name: 'Automatic Order' }).click({ trial: true });
      await host.mouse.move(8, 8);
      await host.keyboard.press('Escape');
      if (width > 850) await queue.evaluate(element => {
        const body = element.closest('.rotation__body');
        body.scrollTop += element.getBoundingClientRect().top - body.getBoundingClientRect().top - 2;
      });
      const png = await window.evaluate(async win => (await win.capturePage()).toPNG().toString('base64'));
      await writeFile(join(queueEvidence, `host-queue-${appearance}-${width}x${height}.png`), Buffer.from(png, 'base64'));
      await queue.getByText('Alex', { exact: true }).click({ trial: true });
    }
  } finally {
    await host.evaluate(appearance => window.tpv.saveSettings({ appearance }), initialAppearance);
    await window.evaluate((win, { size, zoom }) => {
      win.setContentSize(...size);
      win.webContents.setZoomFactor(zoom);
    }, initialGeometry);
    await window.dispose();
  }
  await queue.getByText('Casey', { exact: true }).click({ button: 'right' });
  await host.getByRole('menuitem', { name: 'Edit track or singer…' }).click();
  const edit = host.getByRole('dialog', { name: 'Edit Queued Request' });
  await edit.waitFor();
  await edit.getByLabel('Singer', { exact: true }).selectOption('b');
  await edit.getByLabel('Chosen track').selectOption('v2');
  await edit.getByRole('button', { name: 'Save request' }).click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).requests.find(r => r.id === 'c1').versionId === 'v2');
  let state = await host.evaluate(() => window.tpv.getState());
  assert.equal(state.requests.find(r => r.id === 'c1').singerId, 'b');
  assert.equal(state.requests.find(r => r.id === 'c1').round, 2);
  await queue.getByText('Alex', { exact: true }).click({ button: 'right' });
  assert.equal(await host.getByRole('menuitem', { name: 'Edit track or singer…' }).isEnabled(), true, 'A prepared request remains editable before playback.');
  await host.getByRole('menuitem', { name: 'Edit track or singer…' }).click();
  await edit.waitFor();
  await edit.getByLabel('Singer', { exact: true }).selectOption('c');
  await edit.getByLabel('Chosen track').selectOption('v2');
  await edit.getByRole('button', { name: 'Save request' }).click();
  await waitForHostCondition(host, async () => {
    const current = await window.tpv.getState(), request = current.requests.find(item => item.id === 'a1');
    return current.stagedRequestId === 'a1' && request?.status === 'staged' && request.singerId === 'c' && request.versionId === 'v2';
  });
  assert.equal((await host.evaluate(() => window.tpv.getState())).playback, null);
  await app.close(); app = undefined;
  app = await electron.launch({ executablePath, args, cwd: repo, env, timeout: 30000 });
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath('userData'))), canonicalProfile);
  host = await hostWindow(app); queue = host.locator('[data-queue-list]');
  await queue.getByText('Replacement song', { exact: true }).first().waitFor();
  state = await host.evaluate(() => window.tpv.getState());
  assert.equal(state.stagedRequestId, 'a1');
  assert.deepEqual(state.manualQueueOrder, ['a1', 'c1', 'b1']);
  assert.equal(state.requests.find(r => r.id === 'c1').versionId, 'v2');
  assert.equal(state.requests.find(r => r.id === 'a1').singerId, 'c');
  assert.equal(state.requests.find(r => r.id === 'a1').versionId, 'v2');
  assert.equal(state.requests.find(r => r.id === 'a1').status, 'staged');
  assert.equal(state.playback, null, 'Restart preserves preparation without automatic karaoke playback.');
  await waitForHostCondition(host, async () => (await window.tpv.getMissingLocalMedia())?.includes('missing-media') === true);
  await host.getByRole('list', { name: 'Songs' }).getByText('Missing song', { exact: true }).click({ button: 'right' });
  assert.equal(await host.getByRole('menuitem', { name: 'Add to Queue' }).isDisabled(), true);
  assert.equal(await host.getByRole('menuitem', { name: 'Play Song Now' }).isDisabled(), true);
  const missing = await host.evaluate(() => window.tpv.command({ type: 'request', requestId: 'missing-request', singerId: null, versionId: 'missing-media' }));
  assert.equal(missing.ok, false); assert.match(missing.error, /saved song file is unavailable|Relink File/);
  await host.keyboard.press('Escape');

  const display = app.windows().find(window => window.url().replaceAll('\\', '/').includes('/display/index.html'));
  assert.ok(display);
  const displayErrors = [];
  display.on('console', message => { if (message.type() === 'error') displayErrors.push(message.text()); });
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
  assert.equal((await host.evaluate(() => window.tpv.playPause())).ok, true);
  await waitForHostCondition(host, async () => (await window.tpv.getTimeline()).seekable);
  const adjustment = async () => host.evaluate(() => window.tpv.trackAdjustments.get());
  await waitForHostCondition(host, async () => (await window.tpv.trackAdjustments.get()).key.state === 'ready');
  const setAdjustment = async (kind, value) => {
    const { generation } = await adjustment();
    await host.evaluate(input => window.tpv.trackAdjustments.apply(input), { generation, kind, value });
    await waitForHostCondition(host, async ({ kind, value }) => {
      const state = (await window.tpv.trackAdjustments.get())[kind];
      return state.state === 'ready' && state.value === value;
    }, { kind, value }, { timeout: 9000 }).catch(error => {
      throw new Error(`${error.message}; display console: ${displayErrors.join(' | ')}`);
    });
  };
  await setAdjustment('tempo', 101);
  assert.equal(await display.locator('#video').evaluate(video => video.playbackRate), 1.01);
  const expectPitch = (expected) => display.waitForFunction(expected => {
    const analyser = window.qaPitchAnalyser;
    if (!analyser) return false;
    const db = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(db);
    let loudest = 1;
    for (let i = 2; i < db.length; i++) if (db[i] > db[loudest]) loudest = i;
    return db[loudest] > -60 && Math.abs(loudest * analyser.context.sampleRate / analyser.fftSize - expected) < 26;
  }, expected, { timeout: 8000 });
  await setAdjustment('key', 6);
  await expectPitch(622);
  await setAdjustment('key', -6);
  await expectPitch(311);
  await setAdjustment('key', 0);
  await expectPitch(440);
  assert.equal(await display.locator('#video').evaluate(video => video.playbackRate), 1.01);
  await setAdjustment('key', 2);
  const { generation } = await adjustment();
  await host.evaluate(generation => window.tpv.trackAdjustments.save({ generation, kind: 'key', scope: 'track' }), generation);
  assert.equal((await host.evaluate(() => window.tpv.playPause())).ok, true);
  assert.equal((await host.evaluate(() => window.tpv.playPause())).ok, true);
  assert.equal((await adjustment()).key.value, 2);
  await host.getByRole('list', { name: 'Songs' }).getByText('First song', { exact: true }).click({ button: 'right' });
  assert.equal(await host.getByRole('menuitem', { name: /blacklist/i }).count(), 0);
  await host.getByRole('menuitem', { name: 'Play Song Now' }).click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).playback?.requestId !== 'a1');
  state = await host.evaluate(() => window.tpv.getState());
  assert.equal(state.requests.find(request => request.id === state.playback.requestId).versionId, 'v1');
  assert.equal(state.requests.find(request => request.id === 'a1').status, 'staged');
  assert.deepEqual(state.manualQueueOrder, ['a1', 'c1', 'b1']);
  await waitForHostCondition(host, async () => {
    const { key, tempo } = await window.tpv.trackAdjustments.get();
    return key.state === 'ready' && key.value === 0 && tempo.state === 'ready' && tempo.value === 100;
  });
  await queue.getByText('Casey', { exact: true }).click();
  const remove = host.getByRole('button', { name: 'Remove from Queue', exact: true });
  host.once('dialog', async dialog => {
    assert.match(dialog.message(), /Replacement song/);
    await dialog.dismiss();
  });
  await remove.click();
  assert.equal((await host.evaluate(() => window.tpv.getState())).requests.find(r => r.id === 'a1').status, 'staged');
  host.once('dialog', dialog => dialog.accept());
  await remove.click();
  await waitForHostCondition(host, async () => (await window.tpv.getState()).requests.find(r => r.id === 'a1').status === 'removed');
  console.log('Queue reorder, confirmed removal, file recovery, 1% tempo, measured video pitch shifts, and next-song reset passed with isolated media.');
  }
} finally {
  if (app) await app.close();
  if (temp.startsWith(tempRoot + sep) && (await realpath(temp)) === temp) await rm(temp, { recursive: true, force: true });
}
