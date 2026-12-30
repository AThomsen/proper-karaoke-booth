# CD+G and timed lyrics import

In Song Library, select **Import Songs → Choose Files…**. You can also use **File → Import CD+G / LRC / ZIP…**. Choose an MP3 or CDG and place its partner in the same directory with the same filename stem, or choose a ZIP containing exactly one such pair in the same archive directory. Matching is case-insensitive; duplicate matching names and multi-song archives are rejected rather than guessed.

For LRC, select a UTF-8 `.lrc` file or its same-name MP3, WAV, FLAC, M4A, AAC, Ogg, or Opus audio file. The pair must be in one folder. FFmpeg with libass and FFprobe render timed lines into an MP4 with the same backdrop choice. Enhanced timing is rendered at line level. ZIP import remains available for one MP3/CDG pair.

## CD+G songs play directly

A CD+G ZIP or loose MP3/CDG pair is checked, fingerprinted and linked at import. It is not converted or copied, and FFmpeg is not needed. **Keep the files where they are**, because KaraBooth plays from the originals. Keep a loose pair together in one folder with matching names. Use relink if you move a song: choose its ZIP, or the CDG of a pair.

At Play, the files are read and verified again and held in memory. The fingerprint of a loose pair covers both files, so a change to either one is refused until you relink the song. The original MP3 frames are placed in an in-memory MP4 container without re-encoding, which gives exact seeking for variable-bitrate files. The graphics are drawn live from the audio clock. The Lyric Backdrop preference applies when a song plays, so a change takes effect from the next song without reimporting. The screen's memory-preset background and border are transparent over the backdrop. Songs are limited to one hour. A trailing partial CDG packet is ignored.

Songs converted by an earlier version remain ordinary MP4 songs. Importing the same files again currently adds a second, directly played song. The same song as a ZIP and as a loose pair also counts as two songs.

Limits are 256 MiB for MP3, 32 MiB for CDG and 288 MiB for a ZIP, with at most 1,000 archive entries. Encrypted, unsupported-compression, unsafe-path and symbolic-link archives are rejected. Expanded size and CRC are checked.

## LRC pairs are converted

An LRC pair becomes a managed H.264/AAC MP4 before it is added to Song Library. This requires `ffmpeg` on PATH with libass, H.264 and AAC support. FFmpeg is not bundled in the app installer. Conversion is in a separate process; its progress and Cancel action are available while the host keeps using the application.

By default, converted pairs use **TPV Animated Backdrop (Version 3)**, the supplied TPV video, looping silently behind the lyrics. In **Preferences → Singer Display → Lyric Backdrop**, choose the TPV default, **Custom Video** (an MP4), or **Solid Background**. Save before importing. The backdrop is composed into the MP4 at import time, so changing the preference does not change songs already converted: reimport the pair to use a different backdrop. An unavailable or undecodable selected backdrop fails the import with an instruction to change or disable it and retry; no incomplete song is added. Ordinary video songs keep their own picture.

The source pair is left unchanged. The completed MP4 is stored under the application's `cdg-library` data directory and then uses the same request, rotation, singer display and transport as other imported videos. Filename metadata is parsed from the original pair name, using the library parsing settings captured for this import. Show-database backups do not include these managed videos. Preserve the application data directory along with other media when moving a show.

Cancellation stops FFmpeg before removing this job's staging directory and never adds an incomplete asset. Both cleanup branches check the original directory identity and canonical parent; a replaced directory or junction is left for review. Staging bounds copied bytes and checks file identity before and after copying. These checks do not promise protection against every same-user filesystem race. A completed asset is retained if database persistence throws, because the write outcome might be uncertain; this can leave an orphaned managed directory requiring later review. No automatic cleanup of complete managed videos is implemented. Import errors omit source paths and FFmpeg output. Conversion failures do not remove songs already imported.
