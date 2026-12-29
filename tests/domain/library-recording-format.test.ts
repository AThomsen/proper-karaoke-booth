import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KARASTUDIO_RELEASE_URL, LIBRARY_RECORDING_FORMATS, libraryRecordingFormat } from '../../src/domain/library-recording-format';

test('classifies native kits and persisted imported file or lyric-pair origins', () => {
  assert.equal(libraryRecordingFormat({ localFormat: 'tpvkit' }), 'tpvkit');
  const formats = [
    ['Track.MP4', 'mp4'],
    ['Track.CDG', 'cdg'],
    ['Track.ZIP', 'cdg-zip'],
    ['Track.lrc', 'lrc'],
    ['Track.flac', 'lrc'],
    ['Track.mp3', 'lyric-pair'],
    ['Track.tpvkit', 'unknown'],
    ['Track', 'unknown'],
    ['Track.mov', 'unknown'],
  ] as const;
  for (const [filename, format] of formats) assert.equal(libraryRecordingFormat({}, filename), format);
  assert.equal(libraryRecordingFormat({}), 'unknown');
  assert.ok(LIBRARY_RECORDING_FORMATS.tpvkit.help.includes(KARASTUDIO_RELEASE_URL));
});

test('uses provider-backed format even when an online track has a local playback cache', () => {
  assert.equal(libraryRecordingFormat({ source: { provider: 'karafun', catalog: 'catalog', songId: '123' } }, 'cache.mp4'), 'stream');
  assert.equal(libraryRecordingFormat({ source: { provider: 'youtube', videoId: 'abcdefghijk', brandSlug: 'karaoke-maker' } }, 'cache.mp4'), 'stream');
  assert.equal(libraryRecordingFormat({ source: { provider: 'partytyme', catalog: 'consumer', videoId: '123' } }), 'stream');
  assert.equal(libraryRecordingFormat({ source: { provider: 'dropbox', fileId: 'file', folderId: 'folder', accountScope: 'account' } }), 'mp4');
  assert.equal(libraryRecordingFormat({ source: { provider: 'google-drive', libraryId: 'library', fileId: 'file', contentRevision: 'revision' } }), 'mp4');
  assert.equal(libraryRecordingFormat({ source: { provider: 'ftp', libraryId: 'library', fileId: 'file', contentRevision: 'revision' } }), 'mp4');
});
