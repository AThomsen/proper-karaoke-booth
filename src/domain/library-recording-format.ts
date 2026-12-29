import type { Version } from './index';
import { isManagedLibraryProvider } from './managed-library';

export const KARASTUDIO_RELEASE_URL = 'https://release.thepropervolume.com/studio/';

export const LIBRARY_RECORDING_FORMATS = {
  mp4: { label: 'MP4', help: 'MP4 karaoke video.' },
  tpvkit: { label: 'TPVKIT', help: `A TPV Kit made with KaraStudio. Play timed lyrics and selectable audio stems in KaraBooth. Open KaraStudio downloads at ${KARASTUDIO_RELEASE_URL}` },
  cdg: { label: 'CD+G', help: 'An MP3 and CD+G graphics pair imported as a karaoke video.' },
  'cdg-zip': { label: 'CD+G ZIP', help: 'An MP3 and CD+G graphics pair imported from a ZIP archive and converted to a karaoke video.' },
  lrc: { label: 'LRC', help: 'Audio paired with an LRC timed lyric file and imported as a karaoke video.' },
  'lyric-pair': { label: 'Lyric pair', help: 'An audio and lyric pair imported as a karaoke video. The saved import does not identify the lyric file type.' },
  stream: { label: 'Online', help: 'An online provider recording.' },
  unknown: { label: 'Unknown', help: 'KaraBooth has no recognized format information for this recording.' },
} as const;

export type LibraryRecordingFormat = keyof typeof LIBRARY_RECORDING_FORMATS;

const lrcAudioExtensions = new Set(['aac', 'flac', 'm4a', 'ogg', 'opus', 'wav']);

/** Classify the original recording from its media origin, regardless of any playback cache. */
export function libraryRecordingFormat(version: Pick<Version, 'source' | 'localFormat'>, savedFilename?: string): LibraryRecordingFormat {
  if (version.source) {
    const { provider } = version.source;
    // These connectors index MP4 files, regardless of local download state.
    return provider === 'dropbox' || isManagedLibraryProvider(provider) ? 'mp4' : 'stream';
  }
  if (version.localFormat === 'tpvkit') return 'tpvkit';
  if (!savedFilename) return 'unknown';
  // Media filenames use the persisted original selection for a converted pair.
  const extension = /\.([a-z0-9]+)$/i.exec(savedFilename)?.[1].toLowerCase();
  if (extension === 'mp4') return 'mp4';
  if (extension === 'cdg') return 'cdg';
  if (extension === 'zip') return 'cdg-zip';
  if (extension === 'lrc' || extension && lrcAudioExtensions.has(extension)) return 'lrc';
  if (extension === 'mp3') return 'lyric-pair';
  return 'unknown';
}
