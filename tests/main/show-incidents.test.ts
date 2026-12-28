import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { createInitialState, isVersionAllowed, visibleVersions, type Version } from '../../src/domain';
import { invalidateTrack, invalidRecording, recordingIdentity, restoreTrack } from '../../src/domain/invalid-tracks';
import { parseIncidentAction } from '../../src/shared/incidents';
import { IncidentStore, PlaybackWatchdog, PreparationFailures, sendIncidentCount } from '../../src/main/incident-store';
import { recordIncident } from '../../src/main/show-incidents';
import { MediaStalled, withMediaProgress } from '../../src/main/media-verification';

const song: Version = { id: 'ka', title: 'Demo', artist: 'Someone', rating: 'clean',
  source: { provider: 'karafun', catalog: 'catalog', songId: '43' } };
const other: Version = { ...song, id: 'pt', source: { provider: 'partytyme', catalog: 'consumer', videoId: '43' } };
function show() {
  const state = createInitialState('show','epoch');
  state.versions = [song, other, { ...song, id: 'alias' }];
  state.requests = ['ka', 'alias', 'pt', 'ka'].map((id, i) => ({
    id: 'r'+i, singerId: null, versionId: id, order: i+1, round: 1,
    status: i === 3 ? 'completed' : i === 0 ? 'staged' : 'accepted',
  }));
  state.stagedRequestId = 'r0';
  state.manualQueueOrder = ['r0','r1','r2'];
  state.promotedRequestId = 'r1';
  return state;
}
test('invalidation follows the recording rather than artist/title, with queue cleanup and no resurrection', () => {
  const before = show();
  const after = invalidateTrack(before, song, 'manual', 90);
  assert.deepEqual(after.requests.map(r => r.status), ['removed','removed','accepted','completed']);
  assert.deepEqual(after.manualQueueOrder, ['r2']);
  assert.equal(after.stagedRequestId, null);
  assert.equal(after.promotedRequestId, null);
  assert.deepEqual(visibleVersions(after).map(v => v.id), ['pt']);
  assert.equal(isVersionAllowed(after, 'alias'), false);
  assert.equal(invalidRecording(after, { ...song, id:'reimport' }), true);
  assert.equal(invalidRecording(after, other), false);
  assert.equal(invalidRecording(after, {id:'another'}), false);
  assert.notEqual(recordingIdentity({id:'first'}), recordingIdentity({id:'second'}));
  assert.equal(invalidateTrack(after, song, 'manual', 91), after);
  assert.throws(() => invalidateTrack(before, song, 'stall', 92, 'stale'));
  const back = restoreTrack(after,'ka');
  assert.equal(isVersionAllowed(back,'ka'), true);
  assert.equal(back.requests[0].status,'removed');
});
test('three failed loads count by source in this session, reset on restoration and End Show', () => {
  const failures = new PreparationFailures();
  const id = recordingIdentity(song);
  assert.equal(failures.failed(id),false);
  assert.equal(failures.failed(recordingIdentity(other)),false);
  assert.equal(failures.failed(id),false);
  assert.equal(failures.failed(id),true);
  failures.reset(id);
  assert.equal(failures.failed(id),false);
  failures.reset();
  assert.equal(failures.failed(id),false);
});
test('stall requires continuous observations in the same playing generation, with sleep, pause and progress resetting', () => {
  const watch = new PlaybackWatchdog();
  for (let ms=0; ms < 30000; ms+=2000) assert.equal(watch.observe('one',0,ms),false);
  assert.equal(watch.observe('one',0,30000),true);
  assert.equal(watch.observe('one',0,32000),false);
  for (let ms=34000; ms<100000; ms+=2000) assert.equal(watch.observe('one',ms/1000,ms),false);
  assert.equal(watch.observe('one',98,160000),false);
  for (let ms=162000; ms<190000; ms+=2000) assert.equal(watch.observe('one',98,ms),false);
  assert.equal(watch.observe('two',98,190000),false);
  assert.equal(watch.observe(undefined,98,192000),false);
});
test('filesystem hangs time out without authorizing a late read, cancellation is separate', async () => {
  const abort = new AbortController();
  let inner: AbortSignal | undefined;
  const hung = (signal: AbortSignal) => { inner = signal; return new Promise<void>(() => {}); };
  await assert.rejects(withMediaProgress(hung, abort.signal, 25), MediaStalled);
  assert.ok(inner?.aborted);
  const stopped = withMediaProgress(hung, abort.signal);
  abort.abort();
  await assert.rejects(stopped, /cancelled/);
});
test('private incidents keep details, first-run marker and feedback while developer count gets only enum and version', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'booth-incidents-'));

  const path = join(dir,'incidents.sqlite');
  const sent: unknown[][] = [];
  let log = new IncidentStore(path,'1.2.0',async (...args) => { sent.push(args); return true; });
  t.after(() => { log.close(true); rmSync(dir,{force:true,recursive:true}); });
  assert.equal(log.begin(), false);
  const id = recordIncident(log,'test','sensitive','preparation',{state:show(),song,slug:'test-room',share:false});
  assert.equal(log.list(0)[0].track_details?.title, song.title);
  assert.equal(log.update(id,'user_feedback','private feedback'), true);
  assert.equal(log.update(id,'issue_id',123), true);
  await flush();
  assert.deepEqual(sent,[]);
  recordIncident(log,'test','private text','stall',{state:show(),song,share:true});
  await flush();
  assert.deepEqual(sent,[['stall','1.2.0']]);
  assert.equal(log.list(0)[0].sharing,'sent');
  log.close(false);
  log = new IncidentStore(path,'1.2.0',async () => false);
  assert.equal(log.begin(), true);
  assert.equal(log.list(0)[1].user_feedback,'private feedback');
  assert.equal(log.list(0)[1].issue_id, 123);
  log.record({name:'test',details:'secret',category:'manual'},true);
  await flush();
  assert.equal(log.list(0)[0].sharing,'unavailable');
  log.close(true);
  log = new IncidentStore(path,'1.2.0');
  assert.equal(log.begin(),false);
});
test('incident counting sends one minimal first-party request with redirects disallowed', async t => {
  const mock = t.mock.method(globalThis,'fetch',async (url:string, init:RequestInit) => {
    assert.equal(url,'https://queue.thepropervolume.com/v1/diagnostics/incidents');
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    assert.deepEqual(JSON.parse(String(init.body)),{version:1,category:'stall',platform:process.platform,appVersion:'1.2.0'});
    return new Response(null,{status:503});
  });
  assert.equal(await sendIncidentCount('stall','1.2.0'),false);
  assert.equal(mock.mock.calls.length,1);
});
test('closed incident commands reject invalid pages, private metadata injection and invalid issue numbers', () => {
  assert.ok(parseIncidentAction({operation:'invalid.list',page:0}));
  assert.equal(parseIncidentAction({operation:'incidents.list',page:-1}), null);
  assert.equal(parseIncidentAction({operation:'incidents.add',name:'x',details:'text',user:'client'}),null);
  assert.equal(parseIncidentAction({operation:'incidents.issue',id:2,issueId:0}),null);
  assert.equal(parseIncidentAction({operation:'invalid.add',versionId:'  '}),null);
});
