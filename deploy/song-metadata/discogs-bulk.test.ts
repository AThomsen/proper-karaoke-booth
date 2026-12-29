import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { createGunzip, gzipSync } from 'node:zlib';
import { DiscogsBulkError, extractDiscogsBulk, type DiscogsBulkProvenance, type DiscogsBulkProgress } from './discogs-bulk';
import type { CatalogSong } from './enrichment-model';

const catalog: CatalogSong[] = [{ videoId: 'aaaaaaaaaaA', artist: 'Fixture Artist', title: 'Fixture Song' }];
const sourceUrl = 'https://data.discogs.com/?download=data%2F2026%2Fdiscogs_20261201_releases.xml.gz';
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const artist = (id = '11', name = 'Fixture Artist', extra = '') => `<artist><id>${id}</id><name>${name}</name>${extra}</artist>`;
function release(options: { id?: string; primary?: string; title?: string; tracks?: string; labels?: string;
  master?: string; extra?: string; format?: string; status?: string } = {}) {
  return `<release id="${options.id ?? '101'}" status="${options.status ?? 'Accepted'}">
    <artists>${options.primary ?? artist()}</artists><title>Fixture Single</title>
    <released>2020-04-03</released>${options.master === '' ? '' : `<master_id>${options.master ?? '201'}</master_id>`}
    <formats><format name="Vinyl"><descriptions><description>${options.format ?? 'Single'}</description></descriptions></format></formats>
    ${options.labels ?? '<genres><genre>Rock</genre></genres><styles><style>Indie Rock</style></styles>'}
    <tracklist>${options.tracks ?? `<track><position>A</position><title>${options.title ?? 'Fixture Song'}</title></track>`}</tracklist>
    ${options.extra ?? ''}</release>`;
}
const xml = (...releases: string[]) => '<?xml version="1.0" encoding="UTF-8"?><releases>' + releases.join('') + '</releases>';
function provenance(bytes: Buffer, override: Partial<DiscogsBulkProvenance> = {}): DiscogsBulkProvenance {
  return { dumpDate: '2026-12-01', sha256: sha(bytes), sourceUrl, catalogRevision: '17', compressedBytes: bytes.length, ...override };
}
async function* chunks(bytes: Buffer, size = 17) { for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size); }
async function extract(document: string, songs = catalog, options: Parameters<typeof extractDiscogsBulk>[3] = {}) {
  const bytes = gzipSync(Buffer.from(document));
  return extractDiscogsBulk(chunks(bytes), songs, provenance(bytes), options);
}

test('streams gzip/XML and retains verified CC0 release context without promoting song facts', async () => {
  const bytes = gzipSync(Buffer.from(xml(release())));
  const result = await extractDiscogsBulk(chunks(bytes, 1), catalog, provenance(bytes));
  assert.equal(result.provenance.sha256, sha(bytes));
  assert.equal(result.provenance.compressedBytes, bytes.length);
  assert.equal(result.provenance.licence, 'CC0-1.0');
  assert.equal(result.provenance.catalogRevision, '17');
  assert.match(result.provenance.catalogSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.counts, { catalogEntries: 1, catalogGroups: 1, observedReleases: 1, eligibleReleases: 1,
    matchedReleases: 1, candidateGroups: 1, ambiguousGroups: 0, unknownGroups: 0, dropped: {} });
  const candidate = result.candidates[0];
  assert.equal(candidate.scope, 'release-context'); assert.equal(candidate.decision, 'candidate');
  assert.equal(candidate.agreement, 'single-context'); assert.equal(candidate.genreMasterCount, 1);
  assert.deepEqual(candidate.genres, ['Rock']); assert.deepEqual(candidate.styles, ['Indie Rock']);
  assert.deepEqual(candidate.support[0], { releaseId: '101', masterId: '201', releaseTitle: 'Fixture Single', released: '2020-04-03',
    artistId: '11', artistCredit: 'Fixture Artist', trackTitle: 'Fixture Song', trackPosition: 'A', genres: ['Rock'], styles: ['Indie Rock'] });
  assert.equal('moods' in candidate, false); assert.equal('confirmed' in candidate, false);
});

test('handles XML built-in/numeric entities, CDATA, Unicode boundaries and exact credit normalization', async () => {
  const songs = [
    { videoId: 'aaaaaaaaaaA', artist: '  CAFÉ’S   Band ', title: 'Rock & Soul' },
    { videoId: 'bbbbbbbbbbB', artist: "Cafe\u0301's Band", title: 'Rock & Soul' },
    { videoId: 'ccccccccccC', artist: "Cafe's Band", title: 'Rock & Soul' },
    { videoId: 'ddddddddddD', artist: "Café's Band", title: 'Rock & Soul (Live)' },
  ];
  const result = await extract(xml(release({ primary: artist('11', 'Caf&#233;&apos;s Band'), title: '<![CDATA[Rock & Soul]]>' })), songs);
  assert.equal(result.counts.candidateGroups, 1); assert.equal(result.counts.unknownGroups, 2);
  assert.deepEqual(result.candidates[0].videoIds, ['aaaaaaaaaaA', 'bbbbbbbbbbB']);
  assert.equal(result.candidates[0].support[0].artistCredit, "Café's Band");
});

test('uses explicit ANV and track credits only with the same verified single primary artist ID', async () => {
  const result = await extract(xml(release({ primary: artist('11', 'Fixture Artist (2)', '<anv>Fixture Artist</anv>'),
    tracks: `<track><position>1</position><title>Fixture Song</title><artists>${artist('11')}</artists></track>` })));
  assert.equal(result.counts.candidateGroups, 1);
  assert.equal((await extract(xml(release({ primary: artist('11', 'Fixture Artist (2)') })))).counts.candidateGroups, 0);
  assert.equal((await extract(xml(release({ tracks: `<track><title>Fixture Song</title><artists>${artist('12')}</artists></track>` })))).counts.candidateGroups, 0);
});

test('excludes compilations, Various, extra primary artists, multiple tracks and nested subtracks', async () => {
  const result = await extract(xml(
    release({ id: '101', format: 'Compilation' }), release({ id: '102', primary: artist('194', 'Various') }),
    release({ id: '103', primary: artist() + artist('12', 'Second Artist') }),
    release({ id: '104', tracks: '<track><title>Fixture Song</title></track><track><title>Other Song</title></track>' }),
    release({ id: '105', tracks: '<track><title>Fixture Song</title><sub_tracks><track><title>Movement</title></track></sub_tracks></track>' }),
    release({ id: '106', primary: artist('11', 'Fixture Artist', '<join>Featuring</join>') }),
    release({ id: '107', extra: '<extraartists><artist><role>Featuring</role></artist></extraartists>' }),
    release({ id: '108', status: 'Draft' }),
  ));
  assert.equal(result.counts.observedReleases, 8); assert.equal(result.candidates.length, 0); assert.equal(result.counts.unknownGroups, 1);
  assert.equal(result.counts.dropped.compilation, 1); assert.equal(result.counts.dropped.subtracks, 1);
});

test('keeps absent context labels unknown and never substitutes an artist-wide genre', async () => {
  const result = await extract(xml(release({ labels: '', extra: '<artists><artist><genres><genre>Invented</genre></genres></artist></artists>' })));
  assert.equal(result.candidates.length, 0); assert.equal(result.counts.unknownGroups, 1);
});

test('counts distinct masters, not reissues or unmastered release IDs, as contextual agreement', async () => {
  const sameMaster = await extract(xml(release(), release({ id: '102' })));
  assert.equal(sameMaster.candidates[0].agreement, 'single-context'); assert.equal(sameMaster.candidates[0].support.length, 2);
  const independent = await extract(xml(release(), release({ id: '102', master: '202' })));
  assert.equal(independent.candidates[0].agreement, 'distinct-master-agreement');
  assert.equal(independent.candidates[0].genreMasterCount, 2); assert.equal(independent.candidates[0].styleMasterCount, 2);
  const unknownMaster = await extract(xml(release({ master: '' }), release({ id: '102', master: '' })));
  assert.equal(unknownMaster.candidates[0].agreement, 'single-context'); assert.equal(unknownMaster.candidates[0].genreMasterCount, 0);
});

test('agreement applies separately to known genre and style evidence', async () => {
  const result = await extract(xml(release({ labels: '<genres><genre>Rock</genre></genres>' }), release({ id: '102', master: '202' })));
  assert.equal(result.candidates[0].genreMasterCount, 2); assert.equal(result.candidates[0].styleMasterCount, 1);
  assert.equal(result.candidates[0].agreement, 'single-context');
});

test('suppresses conflicting labels and different artist identities, even without labels', async () => {
  for (const conflict of [
    release({ id: '102', labels: '<genres><genre>Jazz</genre></genres>' }),
    release({ id: '102', labels: '<styles><style>Hard Rock</style></styles>' }),
    release({ id: '102', primary: artist('12'), labels: '' }),
  ]) {
    const result = await extract(xml(release(), conflict));
    assert.equal(result.counts.ambiguousGroups, 1); assert.equal(result.candidates.length, 0); assert.equal(result.counts.unknownGroups, 1);
  }
});

test('does not inflate support from duplicate rows and rejects contradictory reuse of a release ID', async () => {
  const repeated = await extract(xml(release(), release()));
  assert.equal(repeated.candidates[0].support.length, 1); assert.equal(repeated.counts.dropped['duplicate-release-row'], 1);
  const conflicting = await extract(xml(release(), release({ master: '202' })));
  assert.equal(conflicting.candidates.length, 0); assert.equal(conflicting.counts.ambiguousGroups, 1);
});

test('suppresses contradictory release IDs across separate catalog groups', async () => {
  const songs = [...catalog, { videoId: 'bbbbbbbbbbB', artist: 'Fixture Artist', title: 'Second Song' }];
  const result = await extract(xml(release(), release({ title: 'Second Song' })), songs);
  assert.equal(result.counts.ambiguousGroups, 2); assert.equal(result.candidates.length, 0);
  await assert.rejects(extract(xml(release(), release({ id: '102' })), catalog, { limits: { maxMatchedReleaseIds: 1 } }), /identity index/);
});

test('rejects explicit qualified featured credits instead of silently omitting performers', async () => {
  for (const role of ['Featuring [Vocals]', 'Featuring, Vocals', 'Vocals, Featuring [Guest]', 'With [Guest]']) {
    const result = await extract(xml(release({ extra: `<extraartists><artist><role>${role}</role></artist></extraartists>` })));
    assert.equal(result.candidates.length, 0); assert.equal(result.counts.dropped['ambiguous-artist'], 1);
  }
});

test('bounds retained support and global evidence by suppressing the whole affected group', async () => {
  const document = xml(release(), release({ id: '102', master: '202' }));
  for (const limits of [{ maxSupportPerGroup: 1 }, { maxEvidenceBytes: 10 }]) {
    const result = await extract(document, catalog, { limits });
    assert.equal(result.candidates.length, 0); assert.equal(result.counts.unknownGroups, 1); assert.equal(result.counts.dropped.capacity, 1);
  }
});

test('skips oversized release records without accumulating notes or losing later bounded evidence', async () => {
  const result = await extract(xml(release({ id: '102', extra: '<notes>' + 'x'.repeat(6000) + '</notes>' }), release()), catalog,
    { limits: { maxReleaseCharacters: 1800 } });
  assert.equal(result.counts.dropped['oversized-release'], 1); assert.equal(result.counts.candidateGroups, 1);
  assert.equal(result.candidates[0].support[0].releaseId, '101');
});

test('rejects duplicate scalar fields, including an empty first value', async () => {
  const rows = [
    release({ extra: '<title></title>' }),
    release({ primary: artist('11', 'Fixture Artist', '<anv></anv><anv>Other</anv>') }),
    release({ tracks: '<track><title></title><title>Fixture Song</title></track>' }),
  ];
  for (const row of rows) assert.equal((await extract(xml(row))).candidates.length, 0);
});

test('refuses DTDs, custom entities, malformed XML, unexpected root children and unsupported encodings', async () => {
  for (const document of [
    '<!DOCTYPE releases [<!ENTITY local "unsafe">]><releases/>',
    xml(release({ title: '&unknown;' })), '<releases><release></releases>', '<releases><unexpected/></releases>',
    '<?xml version="1.0" encoding="ISO-8859-1"?><releases/>',
    '<releases><release id="1" id="2"/></releases>',
  ]) await assert.rejects(extract(document), /Discogs|XML|bound/);
});

test('bounds compressed/XML/token/depth/output input and rejects invalid UTF-8', async () => {
  const document = xml(release());
  for (const limits of [{ maxCompressedBytes: 10 }, { maxXmlBytes: 10 }, { maxDepth: 2 }, { maxOutputBytes: 10 }])
    await assert.rejects(extract(document, catalog, { limits }), /bound/);
  await assert.rejects(extract('<releases><release id="1" padding="' + 'x'.repeat(2000) + '"/></releases>', catalog,
    { limits: { maxPendingXmlCharacters: 128 } }), /token/);
  const invalid = gzipSync(Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(extractDiscogsBulk(chunks(invalid), catalog, provenance(invalid)), /encoded|encoding|UTF-8/i);
});

async function tokenBudget(document: string, limit: number, accepted: boolean, chunkSize = Number.MAX_SAFE_INTEGER) {
  const bytes = gzipSync(Buffer.from(document)), events: DiscogsBulkProgress[] = [];
  const result = extractDiscogsBulk(chunks(bytes, chunkSize), catalog, provenance(bytes),
    { limits: { maxPendingXmlCharacters: limit }, onProgress: value => events.push(value) });
  if (accepted) {
    assert.equal((await result).candidates.length, 1);
    assert.equal(events.at(-1)?.verified, true);
  } else {
    await assert.rejects(result, error => error instanceof DiscogsBulkError && error.code === 'RESOURCE_LIMIT' && error.resource === 'xml-token');
    assert.equal(events.some(value => value.verified), false);
  }
}
const notesDocument = (notes: string, prefix = '') => '<releases>' + prefix + '<release id="1"><notes>' + notes +
  '</notes></release>' + release() + '</releases>';

test('XML text budgets accept the exact limit and reject one extra unit in every feed phase', async () => {
  for (const length of [63, 64, 65]) for (let prefix = 0; prefix < 32; prefix++)
    await tokenBudget(notesDocument('x'.repeat(length), ' '.repeat(prefix)), 64, length <= 64);
});

test('default XML token bound is exact at 64 KiB boundaries and cannot undercount a long token', async () => {
  const head = '<releases><release id="1"><notes>';
  for (const length of [131_071, 131_072, 131_073]) {
    const document = '<releases>' + ' '.repeat(65_536 - head.length) + '<release id="1"><notes>' + 'x'.repeat(length) +
      '</notes></release>' + release() + '</releases>';
    await tokenBudget(document, 131_072, length <= 131_072);
  }
  for (const prefix of ['', '<!--' + 'x'.repeat(49_152) + '-->'])
    await tokenBudget(notesDocument('x'.repeat(160_000), prefix), 131_072, false);
});

test('irregular gzip-member output cannot precharge a following token against a still sub-cap note', async () => {
  for (const notesLength of [120_000, 131_040]) {
    const head = '<releases>' + ' '.repeat(10) + '<release id="1"><notes>';
    assert.equal(head.length, 43);
    const document = head + 'x'.repeat(notesLength) + '</notes><title>' + 'x'.repeat(33_000) +
      '</title></release>' + release() + '</releases>';
    const rawSizes = [43, 52_000, 65_536, document.length - 43 - 52_000 - 65_536];
    let offset = 0;
    const members = rawSizes.map(length => { const bytes = gzipSync(Buffer.from(document.slice(offset, offset + length))); offset += length; return bytes; });
    const bytes = Buffer.concat(members), emitted: number[] = [];
    // Real Gunzip keeps its 64 KiB output buffer across concatenated members.
    // Prove the actual irregular feed, rather than assuming one XML chunk/member.
    await pipeline(Readable.from(members), createGunzip({ chunkSize: 65_536 }),
      new Writable({ write(chunk: Buffer, _encoding, callback) { emitted.push(chunk.length); callback(); } }));
    assert.deepEqual(emitted, [43, 52_000, 13_493, 52_043, 13_493, document.length - 131_072]);
    const result = await extractDiscogsBulk(members, catalog, provenance(bytes));
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].support[0].releaseId, '101');
    assert.equal(result.counts.observedReleases, 2);
  }
});

test('XML markup, comments and CDATA consume complete raw token spans without charging the next token', async () => {
  for (const prefix of ['', ' ', ' '.repeat(24), ' '.repeat(31)]) {
    for (const [open, close] of [['<!--', '-->'], ['<![CDATA[', ']]>']]) {
      for (const length of [63, 64, 65]) {
        const token = open + 'x'.repeat(length - open.length - close.length) + close;
        await tokenBudget(notesDocument(token, prefix), 64, length <= 64);
      }
    }
    // The comment callback occurs before its final '>'; text must get a fresh
    // full budget, even when the comment ends at a parser write boundary.
    for (const length of [64, 65])
      await tokenBudget(notesDocument('<!--x-->' + 'x'.repeat(length), prefix), 64, length === 64);
    await tokenBudget(notesDocument('<!--x--><!--y-->' + 'x'.repeat(64), prefix), 64, true);
    const open = '<ignored padding="', close = '">';
    for (const length of [63, 64, 65])
      await tokenBudget(notesDocument(open + 'x'.repeat(length - open.length - close.length) + close + '</ignored>', prefix), 64, length <= 64);
  }
});

test('raw XML budget is invariant under compressed chunks, entities, CRLF and surrogate carries', async () => {
  const exact = ['😀'.repeat(32), '\r\n'.repeat(32), '&amp;'.repeat(12) + 'xxxx'];
  for (const chunkSize of [1, 17, 65_536]) for (const prefix of ['', ' '.repeat(31)]) for (const value of exact) {
    assert.equal(value.length, 64);
    await tokenBudget(notesDocument(value, prefix), 64, true, chunkSize);
    await tokenBudget(notesDocument(value + 'x', prefix), 64, false, chunkSize);
  }
});

test('invalid or already excluded releases still enforce lexical bounds and malformed EOF stays fatal', async () => {
  const excluded = (value: string) => notesDocument(value).replace('<release id="1">', '<release id="1" status="Draft">');
  await tokenBudget(excluded('x'.repeat(64)), 64, true);
  await tokenBudget(excluded('x'.repeat(65)), 64, false);
  for (const fragment of ['<!--unterminated', '<![CDATA[unterminated', '<ignored padding="unterminated', 'x'.repeat(64)]) {
    const bytes = gzipSync(Buffer.from('<releases><release id="1"><notes>' + fragment));
    const events: DiscogsBulkProgress[] = [];
    await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes),
      { limits: { maxPendingXmlCharacters: 64 }, onProgress: value => events.push(value) }));
    assert.equal(events.some(value => value.verified), false);
  }
});

test('verifies gzip CRC, full compressed SHA and optional byte pin before returning evidence', async () => {
  const bytes = gzipSync(Buffer.from(xml(release())));
  await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes, { sha256: '0'.repeat(64) })), /pin mismatch/);
  await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes, { compressedBytes: bytes.length + 1 })), /pin mismatch/);
  const broken = Buffer.from(bytes); broken[broken.length - 8] ^= 1;
  await assert.rejects(extractDiscogsBulk(chunks(broken), catalog, provenance(broken)), /check|checksum|data/i);
});

test('requires canonical official dump provenance and bounded unique public catalog identities', async () => {
  const bytes = gzipSync(Buffer.from(xml(release())));
  for (const value of [
    { sourceUrl: 'https://example.com/dump.gz' }, { sourceUrl: sourceUrl + '&other=1' },
    { sourceUrl: sourceUrl.replace('20261201', '20261101') }, { dumpDate: '2026-02-30' }, { catalogRevision: '0017' },
    { unexpected: 'not provenance' },
  ]) await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes, value)), /provenance|URL/);
  await assert.rejects(extractDiscogsBulk(chunks(bytes), [...catalog, ...catalog], provenance(bytes)), /duplicate/);
  await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes), { limits: { maxDepth: 1000 } }), /resource limit/);
});

test('reports bounded progress offsets and only marks verified after final hash confirmation', async () => {
  const events: DiscogsBulkProgress[] = [];
  await extract(xml(release()), catalog, { limits: { progressEveryCompressedBytes: 20 }, onProgress: value => events.push(value) });
  assert.ok(events.length > 2); assert.equal(events.at(-1)?.verified, true); assert.equal(events.at(-1)?.observedReleases, 1);
  assert.ok(events.slice(0, -1).every(value => !value.verified));
  assert.ok(events.every((value, index) => index === 0 || value.compressedBytes >= events[index - 1].compressedBytes));
  const bytes = gzipSync(Buffer.from(xml(release()))); const failed: DiscogsBulkProgress[] = [];
  await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes, { sha256: '0'.repeat(64) }),
    { onProgress: event => failed.push(event) }), /pin mismatch/);
  assert.equal(failed.some(value => value.verified), false);
});

test('aborts a caller-owned stream and propagates stream failures without returning partial evidence', async () => {
  const bytes = gzipSync(Buffer.from(xml(release()))); const controller = new AbortController(); controller.abort();
  await assert.rejects(extractDiscogsBulk(chunks(bytes), catalog, provenance(bytes), { signal: controller.signal }), /abort/i);
  async function* failed() { yield bytes.subarray(0, 10); throw new Error('Synthetic stream unavailable.'); }
  await assert.rejects(extractDiscogsBulk(failed(), catalog, provenance(bytes)), error => error instanceof DiscogsBulkError && error.code === 'INPUT_IO');
});

function launch(args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', resolvePath(), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', pending = ''; let progressResolve = () => {};
  const progress = new Promise<void>(resolve => { progressResolve = resolve; });
  child.stdin.on('error', () => { /* The tested early refusal may close stdin. */ });
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => {
    stderr += chunk; const lines = (pending + String(chunk)).split('\n'); pending = lines.pop()!;
    for (const line of lines) try { if (JSON.parse(line).phase === 'progress') progressResolve(); } catch { /* Assert complete receipts below. */ }
  });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
  return { child, completion, waitProgress: () => Promise.race([progress, completion.then(() => { throw Error('Child ended before progress.'); })]) };
}
async function execute(args: string[], input?: Buffer) {
  const execution = launch(args); execution.child.stdin.end(input); return execution.completion;
}
const receipts = (stderr: string) => stderr.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
const resolvePath = () => resolve('deploy/song-metadata/discogs-bulk.ts');
test('actual stdin CLI accepts the aligned exact token limit and leaves no evidence for one extra unit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-token-test-'));
  try {
    const songs = join(root, 'catalog.jsonl'); await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    const head = '<releases><release id="1"><notes>';
    for (const length of [131_072, 131_073]) {
      const document = notesDocument('x'.repeat(length), ' '.repeat(65_536 - head.length));
      const bytes = gzipSync(Buffer.from(document)), output = join(root, `evidence-${length}.json`);
      const result = await execute(['17', songs, '-', '2026-12-01', sha(bytes), output], bytes);
      if (length === 131_072) {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(JSON.parse((await readFile(output)).toString()).candidates.length, 1);
        assert.equal(receipts(result.stderr).at(-1)?.phase, 'complete');
      } else {
        assert.equal(result.code, 1); assert.equal(result.stdout, ''); await assert.rejects(stat(output));
        const terminal = receipts(result.stderr).at(-1)!;
        assert.equal(terminal.code, 'RESOURCE_LIMIT'); assert.equal(terminal.resource, 'xml-token');
        assert.equal(terminal.outputState, 'not-created'); assert.equal(terminal.verified, false);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('actual CLI emits a private exclusive evidence file only after successful complete verification', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-bulk-test-'));
  try {
    const source = join(root, 'synthetic.xml.gz'), songs = join(root, 'catalog.jsonl'), output = join(root, 'evidence.json');
    const bytes = gzipSync(Buffer.from(xml(release()))); await writeFile(source, bytes); await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    const args = ['17', songs, source, '2026-12-01', sha(bytes), output];
    const first = await execute(args); assert.equal(first.code, 0, first.stderr); assert.equal(JSON.parse(first.stdout).candidateGroups, 1);
    const content = await readFile(output); assert.equal(JSON.parse(content.toString()).candidates[0].scope, 'release-context');
    if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o600);
    const again = await execute(args); assert.notEqual(again.code, 0); assert.deepEqual(await readFile(output), content);
    assert.equal(receipts(again.stderr).at(-1)?.code, 'OUTPUT_EXISTS');
    assert.equal(receipts(again.stderr).at(-1)?.outputState, 'not-created');
    const bad = await execute(['17', songs, source, '2026-12-01', '0'.repeat(64), join(root, 'not-published.json')]);
    assert.notEqual(bad.code, 0); await assert.rejects(stat(join(root, 'not-published.json')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('parser resource failures expose typed static codes without source text', async () => {
  await assert.rejects(extract(xml(release()), catalog, { limits: { maxDepth: 2 } }), error =>
    error instanceof DiscogsBulkError && error.code === 'RESOURCE_LIMIT' && error.resource === 'xml-structure');
  await assert.rejects(extract(xml(release()), catalog, { limits: { maxCompressedBytes: 10 } }), error =>
    error instanceof DiscogsBulkError && error.code === 'RESOURCE_LIMIT' && error.resource === 'compressed-bytes');
});

test('stdin CLI retains full verification, safe receipts and the existing success summary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-stdin-test-'));
  try {
    const songs = join(root, 'catalog.jsonl'), output = join(root, 'output.json');
    await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    const bytes = gzipSync(Buffer.from(xml(release())));
    const result = await execute(['17', songs, '-', '2026-12-01', sha(bytes), output], bytes);
    assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null);
    const content = await readFile(output), summary = JSON.parse(result.stdout);
    assert.equal(summary.outputSha256, sha(content)); assert.equal(summary.candidateGroups, 1); assert.equal(summary.compressedBytes, bytes.length);
    const lines = receipts(result.stderr);
    assert.deepEqual(lines[0], { version: 1, source: 'discogs-bulk', phase: 'input', input: 'stdin' });
    assert.ok(lines.some(line => line.phase === 'verified' && line.verified === true));
    assert.equal(lines.at(-1)?.phase, 'complete'); assert.equal(lines.at(-1)?.outputState, 'complete');
    assert.equal(lines.at(-1)?.outputSha256, sha(content)); assert.equal(lines.at(-1)?.outputBytes, content.length);
    assert.equal(result.stderr.includes(root), false); assert.equal(result.stderr.includes('Fixture Artist'), false);
    assert.deepEqual((await readdir(root)).sort(), ['catalog.jsonl', 'output.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stdin target stays absent until EOF and full compressed verification', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-atomic-test-'));
  try {
    const songs = join(root, 'catalog.jsonl'), output = join(root, 'output.json');
    await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    const bytes = gzipSync(Buffer.from(xml(release()))), execution = launch(['17', songs, '-', '2026-12-01', sha(bytes), output]);
    execution.child.stdin.write(bytes.subarray(0, bytes.length - 8)); await execution.waitProgress();
    await assert.rejects(stat(output), { code: 'ENOENT' });
    execution.child.stdin.end(bytes.subarray(bytes.length - 8));
    const result = await execution.completion; assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse((await readFile(output)).toString()).candidates.length, 1);
    assert.deepEqual((await readdir(root)).sort(), ['catalog.jsonl', 'output.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stdin pin and XML failures produce only closed JSON receipts and no candidate file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-refusal-test-'));
  try {
    const songs = join(root, 'catalog.jsonl'); await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    for (const kind of ['pin', 'xml', 'provenance']) {
      const privateSentinel = 'UNTRUSTED_SOURCE_TEXT_MUST_NOT_APPEAR';
      const bytes = gzipSync(Buffer.from(kind === 'xml' ? '<releases><' + privateSentinel + '></releases>' : xml(release())));
      const output = join(root, kind + '.json');
      const result = await execute(['17', songs, '-', '2026-12-01', kind === 'pin' ? '0'.repeat(64) : kind === 'provenance' ? 'invalid' : sha(bytes), output], bytes);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, ''); await assert.rejects(stat(output), { code: 'ENOENT' });
      const final = receipts(result.stderr).at(-1)!;
      assert.equal(final.phase, 'failed'); assert.equal(final.outputState, 'not-created');
      assert.equal(final.code, kind === 'pin' ? 'PIN_MISMATCH' : kind === 'xml' ? 'INVALID_XML' : 'INVALID_PROVENANCE');
      for (const key of ['compressedBytes', 'xmlBytes', 'observedReleases', 'eligibleReleases', 'matchedReleases', 'retainedGroups', 'maxRssKiB'])
        assert.ok(Number.isSafeInteger(final[key]) && Number(final[key]) >= 0, key);
      assert.equal(final.verified, false); assert.equal(result.stderr.includes(privateSentinel), false); assert.equal(result.stderr.includes(root), false);
    }
    assert.deepEqual(await readdir(root), ['catalog.jsonl']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SIGINT and SIGTERM abort a held stdin worker with typed counters and no partial candidate', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpv-discogs-abort-test-'));
  try {
    const songs = join(root, 'catalog.jsonl'); await writeFile(songs, JSON.stringify(catalog[0]) + '\n');
    const bytes = gzipSync(Buffer.from(xml(release())));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const output = join(root, signal + '.json'), execution = launch(['17', songs, '-', '2026-12-01', sha(bytes), output]);
      execution.child.stdin.write(bytes.subarray(0, 12)); await execution.waitProgress();
      assert.equal(execution.child.kill(signal), true);
      const result = await execution.completion;
      assert.equal(result.code, signal === 'SIGINT' ? 130 : 143, result.stderr); assert.equal(result.signal, null); assert.equal(result.stdout, '');
      const final = receipts(result.stderr).at(-1)!;
      assert.equal(final.phase, 'failed'); assert.equal(final.code, 'ABORTED'); assert.equal(final.signal, signal); assert.equal(final.outputState, 'not-created');
      assert.ok(Number.isSafeInteger(final.compressedBytes)); assert.ok(Number.isSafeInteger(final.xmlBytes)); assert.equal(final.verified, false);
      await assert.rejects(stat(output), { code: 'ENOENT' });
    }
    assert.deepEqual(await readdir(root), ['catalog.jsonl']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
