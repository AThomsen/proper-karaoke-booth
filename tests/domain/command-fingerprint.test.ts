import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyCommand, createInitialState, type Envelope, type ShowState, type Version } from '../../src/domain/index';
import { compactFingerprint, compactReceipts, MAX_LITERAL_FINGERPRINT, sha256 } from '../../src/domain/command-fingerprint';

const settings = { autoApprove: false, rotationMode: 'singer' as const };
const songs = (count: number): Version[] => Array.from({ length: count }, (_, index) =>
  ({ id: `v${index}`, title: `Synthetic Song ${index}`, artist: 'Example Artist', rating: 'unrated' }));
const importSongs = (state: ShowState, versions: Version[]): Envelope => ({ commandId: 'import', showId: state.showId,
  hostEpoch: state.hostEpoch, expectedRevision: state.revision, actor: { role: 'host', id: 'host' }, command: { type: 'addVersions', versions } });

test('the synchronous digest matches Node across padding boundaries and non-ASCII text', () => {
  const samples = [...Array.from({ length: 200 }, (_, length) => 'a'.repeat(length)), 'Blåbærgrød 🎤 日本語'.repeat(500), 'x'.repeat(200_000)];
  for (const sample of samples) assert.equal(sha256(sample), createHash('sha256').update(sample).digest('hex'), `length ${sample.length}`);
});

test('only large fingerprints are digested, and compacting twice changes nothing', () => {
  const literal = 'a'.repeat(MAX_LITERAL_FINGERPRINT);
  assert.equal(compactFingerprint(literal), literal);
  const digest = compactFingerprint(literal + 'a');
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(compactFingerprint(digest), digest);
});

test('a large import keeps a small receipt and still recognizes identical and changed retries', () => {
  const state = createInitialState('show', 'epoch');
  const envelope = importSongs(state, songs(100));
  const applied = applyCommand(state, envelope, settings);
  assert.equal(applied.outcome.ok, true);
  assert.ok(applied.state.receipts[0].fingerprint.length < 100);

  const retry = applyCommand(applied.state, structuredClone(envelope), settings);
  assert.equal(retry.state, applied.state);
  assert.deepEqual(retry.outcome, applied.outcome);

  const changed = songs(100); changed[99].title = 'Different Song';
  const reused = applyCommand(applied.state, { ...envelope, command: { type: 'addVersions', versions: changed } }, settings);
  assert.equal(reused.outcome.ok, false);
  assert.equal(!reused.outcome.ok && reused.outcome.code, 'COMMAND_ID_REUSED');
});

test('receipts saved by older versions match retries before and after conversion', () => {
  const initial = createInitialState('show', 'epoch');
  const envelope = importSongs(initial, songs(20));
  const { state, outcome } = applyCommand(initial, envelope, settings);
  // Older versions stored this canonical command text, with sorted keys, in full.
  const legacy = '{"actor":{"id":"host","role":"host"},"command":{"type":"addVersions","versions":[' +
    songs(20).map(song => `{"artist":"${song.artist}","id":"${song.id}","rating":"unrated","title":"${song.title}"}`).join(',') +
    ']},"expectedRevision":0,"hostEpoch":"epoch","showId":"show"}';
  const small = { id: 'small', fingerprint: '{"command":{"type":"stage"}}', outcome };
  const receipts = [{ id: 'import', fingerprint: legacy, outcome }, small];

  assert.deepEqual(applyCommand({ ...state, receipts }, envelope, settings).outcome, outcome);
  const converted = compactReceipts(receipts);
  assert.deepEqual(converted, [{ ...state.receipts[0] }, small]);
  assert.equal(receipts[0].fingerprint, legacy);
  assert.deepEqual(applyCommand({ ...state, receipts: converted }, envelope, settings).outcome, outcome);
});
