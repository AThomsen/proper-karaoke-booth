// Disposable Electron profile, actual encoders, original fixtures and offline network.
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { strict as assert } from 'node:assert';
import { zip } from '../tests/fixtures/tpvkit.ts';
import { waitForHostCondition } from './wait-for-host-condition.mjs';
import { waitForHostWindow } from './wait-for-host-window.mjs';

const repo = await realpath(resolve('.'));
const require = createRequire(import.meta.url);
const tmp = await realpath(tmpdir());
const root = await mkdtemp(join(tmp,'booth-source-'));
const folder = join(root, 'Originals');
const nested = join(folder, 'North');
const profile = join(root, 'profile');
const files = new Map();
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin','-v','error','-f','lavfi','-i', ...args], { windowsHide:true, timeout:20000 });
const entry = join(repo,'dist/main/index.cjs');
let app;
try {
  await mkdir(nested, { recursive:true });
  await mkdir(profile);
  const video = join(nested,'PV-423 - North - First.mp4');
  const kit = join(nested,'North - Second.TPVKIT');
  const cdg = join(nested,'Third.CDG'), audio = join(nested,'Third.mp3');
  const lrc = join(folder,'West - Fourth.lrc'), companion = join(folder,'West - Fourth.flac');
  const archive = join(folder,'Bundle.zip');
  const external = join(root,'South - Single.MP4');
  ffmpeg('color=c=red:s=320x240:r=15:d=3','-pix_fmt','yuv420p',video);
  ffmpeg('color=c=blue:s=320x240:r=15:d=3','-pix_fmt','yuv420p',external);
  ffmpeg('sine=frequency=220:duration=3',audio);
  ffmpeg('sine=frequency=440:duration=3',companion);
  const graphics = Buffer.alloc(24 * 300 * 3);
  for (let i=0; i<graphics.length; i+=24) { graphics[i]=9; graphics[i+1]=1; }
  await writeFile(cdg, graphics);
  await writeFile(lrc,'[00:00.20]Starting\n[00:01.40]Finishing\n');
  const manifest = { schema:'com.thepropervolume.karaoke-studio',version:1,artist:'Studio',title:'Embedded',durationSeconds:3,
    stems: [{ id:'backing',role:'instrumental', voice:'', name:'Backing',path:'stems/backing.wav',durationSeconds:3,volume:1 }],
    lyrics:[{id:'one',text:'Ready',singer:1,startSeconds:0.1,endSeconds:2.9,words:[{text:'Ready',startSeconds:0.1,endSeconds:2.9}]}],
    singers:[{name:'Test',color:'#ffffff'}]};
  ffmpeg('sine=frequency=330:duration=3','-c:a','pcm_s16le',join(root,'backing.wav'));
  await writeFile(kit,zip([{name:'manifest.json',data:Buffer.from(JSON.stringify(manifest))},
    { name:'stems/backing.wav',data:await readFile(join(root,'backing.wav')) }]));
  ffmpeg('sine=frequency=550:duration=3',join(root,'fifth.mp3'));
  await writeFile(archive,zip([{name:'East - Fifth.cdg',data:graphics},{name:'East - Fifth.mp3',data:await readFile(join(root,'fifth.mp3'))}]));
  for (const path of [video,kit,cdg,audio,lrc,companion,archive,external]) files.set(path,await readFile(path));
  await writeFile(join(profile,'settings.json'),JSON.stringify({ masterVolume:0, desktopUpdateMode:'off',hostSetupPending:false,
    autoBumper:false,bumperOnLaunch:false,sharedCatalogEnabled:false,providerCatalogEnabled:false,youtubeSearchEnabled:false,lyricBackdrop:'none' }));
  await writeFile(join(root,'bootstrap.cjs'),`const {app,dialog}=require('electron');
    app.setPath('userData',process.env.QA_PROFILE); app.setAppPath(process.env.QA_REPO);
    app.getVersion=()=>require(process.env.QA_REPO+'/package.json').version;
    globalThis.fetch=async()=>new Response('Offline fixture',{status:503});
    globalThis.choose=process.env.QA_FOLDER;
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[globalThis.choose]});
    dialog.showMessageBox=async(_window,options)=>{
      if(options.buttons?.[0]==='Remove from Library') {
        globalThis.prompt=options.message;return {response:globalThis.confirmed?0:1};
      }
      return {response:1};
    };
    require(process.env.QA_ENTRY);`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('TPV_')&&k!=='ELECTRON_RUN_AS_NODE'));
  Object.assign(env,{ APPDATA:join(root,'app'),LOCALAPPDATA:join(root,'local'),XDG_CONFIG_HOME:join(root,'config'),XDG_DATA_HOME:join(root,'data'),
    QA_PROFILE:profile,QA_REPO:repo,QA_FOLDER:folder,QA_ENTRY:entry });
  const launch = async () => {
    app=await electron.launch({executablePath:require('electron'),args:[join(root,'bootstrap.cjs'),'--user-data-dir='+profile,'--mute-audio'],cwd:repo,env});
    assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),await realpath(profile));
    return waitForHostWindow(app);
  };
  let host=await launch();
  const active = async () => (await host.evaluate(()=>window.tpv.getState())).versions.filter(v=>!v.removedFromLibrary);
  await host.getByRole('button',{name:'Sources',exact:true}).click();
  const sources=host.getByRole('region',{name:'Filesystem',exact:true});
  const start = async (name, count) => {
    const last = await host.evaluate(async()=> (await window.tpv.imports.status())?.jobId);
    await sources.getByRole('button',{name,exact:true}).click();
    await waitForHostCondition(host,async last=>{const s=await window.tpv.imports.status();return !!s&&s.jobId!==last&&s.phase==='completed';}, last,{timeout:90000});
    const status=await host.evaluate(()=>window.tpv.imports.status());
    assert.equal(status.imported,count,JSON.stringify(status)+' '+JSON.stringify(await host.evaluate(async()=>window.tpv.imports.results((await window.tpv.imports.status()).jobId,0,20))));
    assert.equal(status.failed,0);
  };
  await start('Add Folder…',5);
  const loaded=await active();
  assert.deepEqual(loaded.map(v=>v.artist+' '+v.title).sort(),['East Fifth','North First','North Second','North Third','West Fourth']);
  assert.equal(loaded.find(v=>v.title==='First').trackNumber,'423');
  assert.equal(loaded.find(v=>v.title==='Second').localFormat,'tpvkit');
  await app.evaluate((_,path)=>{globalThis.choose=path;},external);
  await start('Add Files…',1);
  assert.equal((await active()).length,6);

  await host.getByRole('button',{name:'Collections',exact:true}).click();
  await host.getByRole('button',{name:'Imported',exact:true}).click();
  const imported=host.getByRole('region',{name:'Imported playlists'});
  const rows=imported.locator('.playlist-browser__item');
  await rows.nth(1).waitFor();
  const checkRows=async () => {
    const layout=await rows.evaluateAll(buttons=>buttons.map(button=>{
      const range=document.createRange();
      range.selectNodeContents(button.querySelector('strong'));
      const count=button.querySelector('small').getBoundingClientRect();
      return {
        gap:count.left-Math.max(...Array.from(range.getClientRects(),rect=>rect.right)),
        end:count.right,
        overflow:button.scrollWidth-button.clientWidth,
      };
    }));
    assert.equal(layout.length,2);
    assert.ok(layout.every(row=>row.gap>=8 && row.overflow<=1 && Math.abs(row.end-layout[0].end)<=1),JSON.stringify(layout));
  };
  assert.deepEqual(await rows.locator('small').allTextContents(),['5 songs','1 song']);
  await checkRows();
  await rows.nth(1).focus();
  await host.keyboard.press('Space');
  await imported.getByRole('button',{name:'Rename playlist'}).click();
  const longName='LongPlaylist'.repeat(8);
  await imported.getByRole('textbox',{name:'Playlist name',exact:true}).fill(longName);
  await imported.getByRole('button',{name:'Save name'}).click();
  await imported.getByRole('heading',{name:longName}).waitFor();
  const window=await app.browserWindow(host);
  const prior=await window.evaluate(w=>({ size:w.getContentSize(), zoom:w.webContents.getZoomFactor() }));
  await window.evaluate(w=>{ w.unmaximize(); w.setContentSize(780,600); w.webContents.setZoomFactor(1.4); });
  await waitForHostCondition(host,()=>innerWidth<600);
  await checkRows();
  await rows.first().click();
  await imported.getByRole('button',{name:/^Move /}).first().click();
  await imported.getByLabel('Move to').waitFor();
  assert.ok(await imported.evaluate(section=>section.scrollWidth<=section.clientWidth+1),'A long destination must fit the Move form.');
  await imported.getByLabel('Move to').selectOption({label:longName});
  await imported.getByRole('button',{name:'Move song',exact:true}).click();
  await imported.getByRole('status').filter({hasText:longName}).waitFor();
  assert.deepEqual(await rows.locator('small').allTextContents(),['4 songs','2 songs']);
  await checkRows();
  assert.ok(await imported.evaluate(section=>section.scrollWidth<=section.clientWidth+1),'The move confirmation must wrap long names.');
  await window.evaluate((w,{size,zoom})=>{ w.webContents.setZoomFactor(zoom); w.setContentSize(...size); },prior);
  await host.getByRole('button',{name:'Sources',exact:true}).click();
  await app.evaluate((_,path)=>{globalThis.choose=path;},folder);
  const remove=sources.getByRole('button',{ name:'Remove Folder…',exact:true });
  await remove.click();
  await host.waitForTimeout(200);
  assert.match(await app.evaluate(()=>globalThis.prompt), /Remove 5 songs/);
  assert.equal((await active()).length,6);
  await app.evaluate(()=>{globalThis.confirmed=true;});
  await remove.click();
  await waitForHostCondition(host,async()=> (await window.tpv.getState()).versions.filter(v=>!v.removedFromLibrary).length===1);
  await app.close(); app=undefined;
  host=await launch();
  assert.deepEqual((await active()).map(v=>v.title),['Single']);
  for (const [file, bytes] of files) assert.equal(bytes.equals(await readFile(file)),true);
  console.log('PASS: mixed folder, five first-import templates, individual file, playlist spacing and Move at 140% zoom, cancelled and confirmed subtree removal, preserved originals and restart.');
} finally {
  await app?.close();
  if(root.startsWith(tmp+sep+'booth-source-') && await realpath(root)===root) await rm(root,{recursive:true,force:true});
}
