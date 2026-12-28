import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,link,rm,writeFile} from 'node:fs/promises';
import {DEFAULT_SETTINGS} from '../../src/domain/settings';
import {HomeAssistantEntities, defaultEntityYaml, parseEntityOptions} from '../../src/main/home-assistant-entities';
import {parseControlOperation} from '../../src/control/operations';
const snapshot = {
  settings:{...DEFAULT_SETTINGS,hostHandle:'not-for-the-broker',roomQrUrl:'https://private.invalid',boothName:'Not public'},
  device:'Front booth', key:-2, tempo:110, position:19, duration:100, recovery:true, invalid:4, incidents:6,
};
test('complete YAML catalog maps all defaults to unique controls and sensors without private settings', () => {
  const opts = new HomeAssistantEntities('unused');
  const parsed = parseEntityOptions(defaultEntityYaml());
  assert.equal(parsed.size,opts.list().length);
  assert.ok(parsed.size > 150 && parsed.size <= 256);
  for (const v of parsed.values()) assert.equal(v.enabled,true);
  const {entities,legacy_entities} = opts.project(snapshot,true);
  assert.equal(entities.length + Object.keys(legacy_entities).length,parsed.size);
  assert.equal(legacy_entities.live_queue,'Live Queue');
  assert.equal(entities.find(x=>x.id==='key')?.value,-2);
  assert.equal(entities.find(x=>x.id==='device_name')?.value,'Front booth');
  assert.equal(entities.find(x=>x.id==='tempo')?.value,110);
  assert.ok(Buffer.byteLength(JSON.stringify(entities)) < 60000);
  assert.doesNotMatch(JSON.stringify(entities),/not-for-the-broker|private\.invalid|Not public/i);
  assert.ok(opts.project(snapshot,false).entities.every(x=>x.type==='sensor'));
  for (const entity of entities) {
    if (entity.type==='sensor') continue;
    const raw = entity.type==='button' ? 'press' : String(entity.value);
    const command=opts.command(entity.id,raw);
    if ('operation' in command) assert.deepEqual(parseControlOperation(command.operation),command.operation);
  }
});
test('editing never overwrites an existing YAML, rejected reload preserves the last good config and a disabled control cannot run', async t => {
  const dir=await mkdtemp(join(tmpdir(),'booth-ha-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const file=join(dir,'home-assistant.yaml');
  const host=new HomeAssistantEntities(file);
  await host.load(true);
  const yaml=await readFile(file,'utf8');
  const changes=yaml.replace('Live Queue"','Floor show"').replace(/(playback_play:\s+- name: "Play"\s+enabled: )true/,'$1false');
  await writeFile(file,changes);
  await host.load(true);
  assert.equal(await readFile(file,'utf8'),changes);
  await host.load();
  assert.equal(host.project(snapshot,true).legacy_entities.live_queue,'Floor show');
  assert.equal(host.enabled('playback_play'),false);
  assert.throws(()=>host.command('playback_play','press'));
  await writeFile(file,'entities: {}');
  await assert.rejects(host.load());
  assert.equal(host.enabled('playback_play'),false);
  await link(file,join(dir,'other'));
  await assert.rejects(host.load(true));
});
test('host controls are explicit, with validated values and no secrets or consent by network command', () => {
  const opts=new HomeAssistantEntities('unused');
  assert.deepEqual(opts.command('tempo','110'),{operation:{operation:'tempo.set',value:110}});
  assert.deepEqual(opts.command('master_volume','80'),{setting:'masterVolume',value:0.8});
  assert.deepEqual(opts.command('auto_advance','false'),{setting:'autoAdvance',value:false});
  assert.deepEqual(opts.command('end_show','press'),{menu:'endShow'});
  assert.deepEqual(opts.command('edit_share_incidents','press'),{menu:'settings:updates'});
  for(const [id,value] of [['unknown','press'],['playback_play','on'],['key','1.2'],['tempo','126'],['key','+1'],
    ['share_incidents','true'],['allow_everyone_queue_management','true'],['show_room_qr','yes'],['appearance','file:bad']])
    assert.throws(()=>opts.command(id,value));
  for(const action of ['entities','edit','reload']) {
    assert.ok(parseControlOperation({operation:'home-assistant.'+action}));
    assert.throws(()=>parseControlOperation({operation:'home-assistant.'+action,path:'anywhere'}));
  }
});
test('YAML has strict bounded structure and no aliases or arbitrary control names', () => {
  for(const bad of ['x'.repeat(65537),'entities: { controls: {}, sensors: {}, extra: true }',
    'entities: { controls: {}, sensors: {}, sensors: {} }',
    'entities: { controls: &items {}, sensors: *items }',
    'entities: { controls: {exec: [{name: Test, enabled: true}]}, sensors: {} }',
    'entities: { controls: {playback: [{name: Test, enabled: yes}]}, sensors: {} }',
    'entities: { controls: {playback: [{name: Test, enabled: true, cmd: nope}]}, sensors: {} }'])
    assert.throws(()=>parseEntityOptions(bad));
});
