import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopSongbook, projectDesktopSongbook } from '../../src/main/desktop-songbook';
import type { Version } from '../../src/domain';
import { EMPTY_SONGBOOK, type SongbookReceipt } from '../../src/domain/singer-songbook';

function receipt(): SongbookReceipt {
  return {
    revision: 4, publicSlug: null, publicPlaylists: [], receiptHistoryStartRevision: 0,
    data: { ...EMPTY_SONGBOOK, playlists: [
      { id: 'mine', name: 'Favorites', recordings: [
        { title: 'From this room', artist: 'Sampler', id: 'library-id', roomId: 'current-room' },
        { title: 'From another room', artist: 'Sampler', id: 'library-id', roomId: 'other-room' },
        { title: 'Exact provider recording', artist: 'Sampler', recordingKey: 'youtube:ABCDEFGHIJK' },
      ] },
    ] },
  };
}

test('Songbook matches room references only to the active room and portable keys only to unambiguous recordings', () => {
  const versions: Version[] = [
    { id: 'library-id', title: 'Imported song', artist: 'Sampler', rating: 'clean' },
    { id: 'provider', title: 'Exact provider recording', artist: 'Sampler', rating: 'clean', source: { provider: 'youtube', videoId: 'ABCDEFGHIJK' } },
    { id: 'cover', title: 'Exact provider recording', artist: 'Sampler', rating: 'clean', source: { provider: 'youtube', videoId: 'ZYXWVUTSRQP' } },
  ];
  const projected = projectDesktopSongbook(receipt(), versions, new Map(), 'current-room');
  assert.deepEqual(projected[0].tracks.map(track => track.versionId), ['library-id', undefined, 'provider']);
  assert.doesNotMatch(JSON.stringify(projected), /current-room|other-room|youtube:ABCDEFGHIJK/);
  assert.deepEqual(projectDesktopSongbook(receipt(), [...versions, { ...versions[1], id: 'provider-copy' }], new Map())[0].tracks
    .map(track => track.versionId), [undefined, undefined, undefined]);
});

test('signing out fences an in-flight Songbook read and clears private data even if the old response later succeeds', async () => {
  let resolveRead: (value: Response) => void = () => { throw new Error('Refresh not started'); };
  let reads = 0, logouts = 0;
  const desktop = new DesktopSongbook({ load: async () => null, save: async () => true, clear: async () => {} },
    async url => {
      const request = String(url);
      if (request.endsWith('/password/login')) return Response.json({ account: { name: 'First Singer' }, token: 'a'.repeat(43) });
      if (request.endsWith('/logout')) { logouts++; return Response.json({ ok: true }); }
      assert.ok(request.endsWith('/songbook'));
      if (++reads === 1) return Response.json(receipt());
      return new Promise<Response>(resolve => { resolveRead = resolve; });
    });
  await desktop.signIn({ identifier: 'first@example.test', password: 'fixture password', remember: false });
  assert.equal(desktop.status().playlistCount, 1);
  const late = desktop.refresh();
  await desktop.signOut();
  resolveRead(Response.json(receipt()));
  await late;
  assert.deepEqual(desktop.view(), { state: 'signed-out', message: undefined });
  assert.equal(desktop.status().playlistCount, 0);
  assert.equal(logouts, 1);
});

test('public mobile saves use only an exact verified recording, ignoring private display text and ambiguous matches', () => {
  const data = receipt();
  const id = 'ABCDEFGHIJK';
  const entry = {title:'Catalog name',artist:'Artist',youtubeId:id};
  const key = 'youtube:ABCDEFGHIJK';
  data.data.playlists[0].recordings = [
    {title:'Unverified title',artist:'Other',source:'karaokenerds',recordingKey:key},
    {title:'Title only',artist:'Other',source:'karaokenerds'},
    {title:'Outside catalog',artist:'Other',source:'youtube',recordingKey:key},
  ];
  const project = (versions:Version[], youtubeId=id) =>
    projectDesktopSongbook(data,versions,new Map(),undefined,new Map([[id,{...entry,youtubeId}]]))[0].tracks;
  assert.deepEqual(project([]).map(track=>track.catalogTrack), [entry,undefined,undefined]);
  assert.equal(project([])[0].title,entry.title);
  assert.equal(project([], 'XXXXXXXXXXX')[0].catalogTrack,undefined);
  const version:Version={id:'v1',title:'Local',artist:'Artist',source:{provider:'youtube',videoId:id},rating:'unrated'};
  assert.equal(project([version])[0].versionId,'v1');
  assert.equal(project([version,{...version,id:'v2'}])[0].catalogTrack,undefined);
});
