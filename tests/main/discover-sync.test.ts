import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEGACY, MANIFEST, DiscoverCache, readManifest } from '../../src/main/discover-cache';
import { fetchDiscover } from '../../src/main/discover-client';
import { DiscoverIndex, type DiscoverScope } from '../../src/main/discover-index';
import { parseArtistReferences, validDiscoverQuery, type DiscoverQuery, type DiscoverSong } from '../../src/domain/discover';

const json = (obj: unknown) => Buffer.from(JSON.stringify(obj));
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const song = (index: number): DiscoverSong => ({
  id: 'song'+index, title: 'Example '+index, artist:'Sample',
  genres:['Rock'], styles:['Indie'], moods:['Upbeat'],
  metadataEvidence: { genres:{ source:'wikidata',basis:'artist-fallback',ids:['Q43'] },
    styles:{ source:'discogs',basis:'release-context',ids:['423'] }, moods:{source:'acousticbrainz',basis:'model-estimate'} },
  recordings:[{youtubeId:String(index).padStart(11,'0'),artist:'Sample',title:'Example '+index}],
});
function edition(groups: DiscoverSong[][]) {
  const files = new Map<string,Buffer>();
  const parts = groups.map(songs => {
    const bytes = json({version:1,catalogRevision:'37',songs});
    const sha256 = digest(bytes), file = 'discover-'+sha256+'.json';
    files.set(file,bytes);
    return {bytes:bytes.length,sha256,file};
  });
  const count = groups.flat().length;
  const manifest = {version:1,metadataRevision:digest(json(parts)),catalogRevision:'37',generatedAt:'2026-12-29T10:00:00Z',parts,
    coverage: {songs:count,recordings:count,genres:count,styles:count,moods:count,unclassified:0}};
  files.set(MANIFEST,json(manifest));
  return {files,manifest};
}
const query: DiscoverQuery = { filters:{genres:[],styles:[],moods:[],unclassified:false},sort:'title',offset:0,libraryOnly:false };
const scope: DiscoverScope = { library:[],recent:[],excluded:[],catalogAllowed:true,includeNew:true,blockedVideos:[],songBlacklist:[],artistBlacklist:[] };

test('synchronizes all parts, refreshes independent metadata, rejects corrupt updates and retains a verified offline edition',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'booth-discover-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let data=edition([[song(1)],[song(2)]]);
  const read = async (file:string) => { const bytes=data.files.get(file); assert.ok(bytes); return bytes; };
  const path=join(dir,'edition.sqlite');
  const first=new DiscoverCache(path,read);
  try {
    const result=await first.sync();
    assert.equal(result.source,'current'); assert.equal(result.snapshot.songs.length,2);
    assert.deepEqual(result.snapshot.songs[1].metadataEvidence,song(2).metadataEvidence);
    data=edition([[song(1)],[{...song(2),genres:['Jazz']}]]);
    const next=await first.sync(true); assert.notEqual(next.revision,result.revision);
    assert.equal(next.snapshot.songs[1].genres[0],'Jazz');
    data=edition([[song(3)],[song(4)]]);
    const corrupt=data.files.get(data.manifest.parts[1].file)!;
    corrupt[1]++;
    const prior=await first.sync(true);
    assert.equal(prior.source,'cached');assert.equal(prior.revision,next.revision);
    assert.deepEqual(prior.snapshot.songs.map(v=>v.id),['song1','song2']);
  } finally { first.close(); }
  const reopened=new DiscoverCache(path,async()=>{ throw Error(); });
  try { const result=await reopened.sync();assert.equal(result.source,'cached');assert.deepEqual(result.snapshot.songs[1].genres,['Jazz']); }
  finally { reopened.close(); }
});

test('manifest and part validation reject path tricks, inflated counts, duplicate identities and incorrect classifications',async()=>{
  const {manifest}=edition([[song(1)]]);
  for (const bad of [
    {...manifest,parts:[]},{...manifest,metadataRevision:'old'},{...manifest,parts:Array(65).fill(manifest.parts[0])},
    {...manifest,parts:[{...manifest.parts[0],file:'../other'}]},{...manifest,parts:[{...manifest.parts[0],bytes:4194305}]},
    {...manifest,coverage:{...manifest.coverage,songs:250001}},
  ]) assert.throws(()=>readManifest(json(bad)));
  for (const groups of [
    [[song(1)],[{...song(2),id:'song1'}]], [[song(1)],[{...song(2),recordings:song(1).recordings}]],
    [[{...song(1),moods:[]}]], [[{...song(1),metadataEvidence:{genres:{source:'wikidata',basis:'artist-fallback',ids:['bad']}}}]],
  ] as DiscoverSong[][][]) {
    const cache=new DiscoverCache(':memory:',async file=>edition(groups).files.get(file)!);
    try {assert.equal((await cache.sync()).source,'offline');} finally {cache.close();}
  }
});
test('fetch uses only fixed-origin anonymous requests, with streamed size and redirect limits',async()=>{
  const requests:string[]=[];
  const request = async (file:string) => fetchDiscover(file,new AbortController().signal,async (url,options)=>{
    requests.push(String(url));
    assert.equal(options?.credentials,'omit');assert.equal(options?.redirect,'error');
    assert.equal(options?.body,undefined);
    return new Response(new Uint8Array(65537));
  });
  await assert.rejects(request('../host'));
  await assert.rejects(request(MANIFEST));
  await request(LEGACY);
  assert.deepEqual(requests,[MANIFEST,LEGACY].map(name=>'https://apps.thepropervolume.com/v1/catalog/'+name));
  assert.ok(validDiscoverQuery(query));
  assert.equal(validDiscoverQuery({...query,offset:-1}),false);
  assert.equal(validDiscoverQuery({...query,filters:{...query.filters,moods:[{}]}}),false);
});
test('matches the whole library locally, keeps exact identities, declines ambiguous matches and rescans edits',()=>{
  const songs=[song(1),{...song(2),title:'Example 1',recordings:[{...song(2).recordings[0],title:'Example 1'}]},song(3)];
  const index=new DiscoverIndex({source:'current',revision:'r',snapshot:{version:1,catalogRevision:'37',songs}});
  const local={ ...scope, library:[
    { id:'v1', title:'Example 1',artist:'Sample',label:'Local' },
    { id:'v2', title:'example 3',artist:' Sample ',label:'TPVKIT' },
    { id:'v3', title:'New',artist:'Other',label:'Provider' },
  ] };
  const result=index.browse(local,{...query,libraryOnly:true});
  assert.equal(result.status,'ready');
  assert.equal(result.page.scanned,3);assert.equal(result.page.tagged,2);
  const lookup=(id:string)=>result.snapshot.songs.find(value=>value.library?.some(item=>item.id===id))!;
  assert.deepEqual(lookup('v1').styles,[]);assert.deepEqual(lookup('v1').genres,['Rock']);
  assert.deepEqual(lookup('v2').moods,['Upbeat']);assert.deepEqual(lookup('v3').genres,[]);
  local.library[2].title='Example 3';local.library[2].artist='Sample';
  const next=index.browse(local,{...query,libraryOnly:true});
  assert.equal(next.status,'ready');assert.equal(next.page.tagged,3);
  const merged=next.snapshot.songs.find(item=>item.library?.length===2)!;
  assert.deepEqual(merged.library?.map(item=>item.id),['v2','v3']);assert.deepEqual(merged.recordings,[]);
});
test('browse pages enforce disabled sources, blocked videos, policy, tags and blacklist before counting',()=>{
  const songs=Array.from({length:57},(_,i)=>song(i));
  const index=new DiscoverIndex({source:'current',revision:'r',snapshot:{version:1,catalogRevision:'37',songs}});
  const result=index.browse({...scope,blockedVideos:['00000000002'],excluded:['catalog:youtube:00000000000'],
    songBlacklist:[{artist:'Sample',title:'Example 1'}]}, {...query,offset:48});
  assert.equal(result.status,'ready');assert.equal(result.page.matches,54);
  assert.equal(result.snapshot.songs.length,6);assert.deepEqual(result.page.facets.genres,[['Rock',54]]);
  const restricted=index.browse({...scope,includeNew:false},query);
  assert.equal(restricted.status,'ready');assert.equal(restricted.page.total,0);
  assert.equal(index.browse({...scope,catalogAllowed:false},query).status,'disabled');
});

test('a verified artist directory matches private songs offline without assigning recording moods or inflating catalog counts',async t=>{
  const {manifest,files} = edition([[song(1)]]);
  const artist = {artist:'Distant Voices', genres:['Pop'], styles:['Synthpop'], metadataEvidence:{
    genres:{source:'wikidata',basis:'artist-fallback',ids:['Q123']},
    styles:{source:'discogs',basis:'artist-fallback',ids:['123']},
  }};
  const refs = [artist,{...artist,artist:'Uncertain'}, {...artist,artist:'Uncertain',genres:['Rock']}];
  const bytes = json({version:1,catalogRevision:'37',songs:[], artistReferences:refs});
  const sha256 = digest(bytes), file = 'discover-'+sha256+'.json';
  manifest.parts.push({file,sha256,bytes:bytes.length});
  files.set(file, bytes);
  files.set(MANIFEST,json(manifest));
  const dir=mkdtempSync(join(tmpdir(),'booth-artist-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'edition.sqlite');
  const first=new DiscoverCache(path, async file=>files.get(file)!);
  try {
    const data=await first.sync();
    assert.equal(data.source,'current');
    assert.equal(data.snapshot.songs.length,1);
  } finally { first.close(); }
  const next=new DiscoverCache(path,async()=>assert.fail('unexpected network'));
  try {
    const index=new DiscoverIndex(await next.sync(false,false));
    const result=index.browse({...scope,library:[
      {id:'local-1',title:'My private track',artist:' DISTANT voices ',label:'Local'},
      {id:'local-2',title:'Rare track',artist:'Uncertain',label:'Local'},
    ]},{...query,libraryOnly:true});
    assert.equal(result.status,'ready');
    assert.equal(result.page.matches,2);
    const [match,conflict]=result.snapshot.songs;
    assert.deepEqual(match.genres,['Pop']);
    assert.deepEqual(match.styles,['Synthpop']);
    assert.deepEqual(match.moods,[]);
    assert.deepEqual(match.recordings,[]);
    assert.deepEqual(match.metadataEvidence,artist.metadataEvidence);
    assert.deepEqual(conflict.genres,[]);
    assert.deepEqual(conflict.styles,['Synthpop']);
    assert.equal(Object.hasOwn(result.snapshot,'artistReferences'),false);
  } finally { next.close(); }
  assert.equal(parseArtistReferences([{...artist,moods:['Upbeat']}]),null);
  assert.equal(parseArtistReferences([{...artist,metadataEvidence:{}}]),null);
  assert.equal(parseArtistReferences([{...artist,metadataEvidence:song(1).metadataEvidence}]),null);
});
