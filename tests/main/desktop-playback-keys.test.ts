import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextPlaybackVolume, PlaybackMediaCommands, playbackHardwareKey, playbackWindowsCommand } from '../../src/shared/desktop-playback-keys';

test('delivered semantic media input maps to playback without overriding bare function keys', () => {
  assert.equal(playbackHardwareKey('F11', 'F11'), undefined);
  assert.equal(playbackHardwareKey('MediaPause', 'F8'), 'pause');
  assert.equal(playbackHardwareKey('Unidentified', 'MediaTrackNext'), 'next');
  assert.equal(playbackHardwareKey('MediaTrackPrevious', 'MediaTrackPrevious'), 'previous');
  assert.equal(playbackHardwareKey('AudioVolumeMute', 'F10'), 'mute');
  assert.equal(playbackHardwareKey('AudioVolumeUp', 'AudioVolumeUp'), 'volumeUp');
  assert.equal(playbackHardwareKey('AudioVolumeDown', 'AudioVolumeDown'), 'volumeDown');
  assert.equal(playbackWindowsCommand('media-play-pause'), 'toggle');
  assert.equal(playbackWindowsCommand('media-nexttrack'), 'next');
  assert.equal(playbackWindowsCommand('media-previoustrack'), 'previous');
  assert.equal(playbackWindowsCommand('volume-mute'), 'mute');
  assert.equal(playbackWindowsCommand('browser-forward'), undefined);
});

test('duplicate transport routes collapse while deliberate repeated presses still work', () => {
  const commands = new PlaybackMediaCommands();
  assert.equal(commands.accept('toggle', 'keyboard', 1000), true);
  assert.equal(commands.accept('pause', 'session', 1010), false);
  assert.equal(commands.accept('toggle', 'windows', 1020), false);
  assert.equal(commands.accept('previous', 'session', 1030), true);
  assert.equal(commands.accept('next', 'windows', 1040), true);
  assert.equal(commands.accept('next', 'session', 1050), false);
  assert.equal(commands.accept('next', 'windows', 1060), true);
  assert.equal(commands.accept('previous', 'windows', 1200), true);
  assert.equal(commands.accept('volumeDown', 'keyboard', 1210), true);
  assert.equal(commands.accept('volumeDown', 'keyboard', 1220), true);
});

test('playback volume steps are clamped and mute restores a remembered level', () => {
  assert.equal(nextPlaybackVolume('mute', .45, 1), 0);
  assert.equal(nextPlaybackVolume('mute', 0, .45), .45);
  assert.equal(nextPlaybackVolume('volumeUp', .45, 1), .5);
  assert.equal(nextPlaybackVolume('volumeUp', .98, 1), 1);
  assert.equal(nextPlaybackVolume('volumeDown', .02, 1), 0);
});
