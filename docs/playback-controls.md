# Playback controls

KaraBooth prepares approved requests automatically. Press **Play/Pause** to begin the staged first turn. The singer window opens on its remembered connected monitor, then the closest non-host screen, then the host screen. Closing the visible singer window keeps the preview and current playback available.

**Automatically play queued requests** under **Preferences → Queue & Rooms** defaults on. A newly approved request can start idle playback as soon as the performer and media are ready. Pending requests still need approval, and a paused performance stays paused. Turn this setting off to start an idle queue manually.

Natural completion or confirmed Skip automatically starts the next eligible song after the saved gap and required media preparation when automatic advancement is enabled. Pending requests still need acceptance in moderation mode. A positive gap can play bumper music. Zero permits a seamless next start. Stop cancels pending advancement and bumper audio even without an active karaoke generation. Pause retains the active turn. Launch and restart leave karaoke stopped. Startup bumper is a separate enabled-by-default preference.

**System Default** follows the operating system's audio output as it changes. A saved explicit audio output uses System Default while that device is unavailable and returns to the saved output when it reconnects. Successful routing preserves the song and its play or pause state. A confirmed routing failure appears in the host's notices and requires a deliberate Play after recovery.

In **Preferences → Audio → Audio Controls**, use **Applause Volume** to set the clapping level. It defaults to 75%. Set it to 65% to match the previous sound level. Global Volume still scales applause and mutes it at zero. Both host- and singer-triggered applause use the same desktop level. Native KaraFun count-ins display compact beat dots that follow the track's timing.

The host's bottom transport includes a playback-position slider, elapsed and remaining time, and Rewind/Forward 10 seconds. Drag the slider or use its arrow, Page Up/Down, Home and End keys. Controls are disabled until the active player reports a finite duration and seekable media.

When focus is outside another keyboard control, **Left** and **Right** seek by 10 seconds. Add **Ctrl** to seek by 60 seconds. The host and singer player share these shortcuts. Text fields, sliders, menus, queue navigation, separators and display paging keep their own arrow behavior. The **Playback** menu exposes the same seek intervals.

Delivered media keys control play/pause, stop, restart, skip, mute and volume. Next Track skips the active turn immediately. The transport button, menu and configured Skip shortcut still require confirmation. Play/Pause, Previous and Next use the running show. Mute and volume apply to the karaoke and applause level. If your desktop reserves volume buttons, use the Global Volume slider or **Playback** menu. The local CLI offers `playback rewind [10|60]`, `playback forward [10|60]`, `playback mute`, `playback volume-up` and `playback volume-down`. [Keyboard shortcuts](keyboard-shortcuts.md) · [Local control CLI](local-control-api.md)

Seeking a paused performance keeps it paused. Only the current generation may acknowledge a seek; stale events from an earlier performance cannot update the current position. An acknowledged position is saved through the existing authority and is restored paused after restart. Seeking very near the endpoint can still lead naturally to the song ending when it plays.

A legacy Singa song already active when updating has a recovery panel with **Complete Turn**, **Skip Turn** and **Return to Queue**. Confirm that the browser is silent before resolving that interrupted performance. New Singa turns cannot start; normal playback resumes with the next eligible song. [Singa browser turns](host-workspace.md#singa-browser-turns)

Native TPV Kits use the same transport and timeline. Open **Vocal Mix** while playing a kit to control separate named audio stems and restore the authored levels. Synchronized lyrics, CD+G graphics and supported backgrounds follow playback and seeking. All stems follow one tempo clock, with a single key change applied to the mix. [Import TPV Kits](host-workspace.md#karastudio-tpv-kits)

Imported MP4s and permanently downloaded YouTube videos use the same local player and host timeline. The separate embedded preview remains outside the show transport. Output routing, real-device audio/lyric synchronization and recovery on physical show hardware still require verification.

The singer video fits within the window viewport with preserved aspect ratio and no page scrolling, including portrait and 4:3 videos. Optional branding and singer captions overlay the picture; they do not add height. The viewport regression checks three video shapes across four large, small and portrait window sizes.

Developer notes: `PlaybackTimeline` validates finite positions and duration, serializes seeks, requires decoder/provider acknowledgement and ignores telemetry during a pending seek. Display requests/acknowledgements have an unpredictable request ID and performance generation. Closing the app gives an in-flight seek a bounded chance to settle before the database closes; an unacknowledged seek is not promised durable.

## Keep the show going after a recording fails

Dropbox, Google Drive and FTP/SFTP recordings begin preparing in a bounded background queue. KaraBooth prioritizes the staged and approved requests. Karaoke Nerds and YouTube downloads begin after approval. The host can fix issues discovered during preparation without waiting for the singer's turn.

When a queued recording cannot start, KaraBooth moves the approved request to the back and tries the next available performance. Check the host notice for the reason, and use **View Logs** to filter by source. A song that has already played can pause on a media or output error so the host can recover that performance. See [Troubleshooting](troubleshooting.md#a-song-does-not-play).

## Queue Display

Open **Window → Queue Display → Open Queue Display** for a separate, silent audience window. Use **Move to Display…**, **Toggle Full Screen**, or drag the window to its monitor. Use a separate monitor for fullscreen when the Singer Display is open. Escape exits fullscreen. If the queue monitor disconnects, reopen the queue from the Window menu after reconnecting it. The Queue Display has its own remembered placement and fullscreen state. Opening or closing it leaves the singer player running.

In **Preferences → Displays → Queue Display**, choose **Upcoming queue** or **All Singers**. All Singers includes active people with nothing queued. **Show points** and **Show songs sung** are opt-in and cover the current show. Points come from show participation. Songs sung counts completed performances and gives each duet partner one completion. Use the actions above the Queue Display settings, the Window menu, or the focused display’s Left and Right arrow keys to page. **Larger TV text** fits fewer rows per page. **Cycle pages automatically** rotates both queue views every 15 seconds and respects reduced motion.

For the primary **Singer Display**, enable **Show the full queue between songs** under **Displays → Singer Display → Between songs**. After a song completes or is skipped, the full queue can fill the waiting screen until performance playback takes over. The compact **Show the next singers** footer remains a separate setting. Intermission totals require their own opt-in. Anyone watching the existing LAN or internet singer-screen mirror can see the intermission view and any totals enabled there.

**Count down to the next singer** is on by default under **Displays → Queue Display**. The countdown appears only when automatic playback is armed and the staged track is ready. Turn it off there or set `showQueueCountdown` to `false` in settings.json. During a pause interval, the **Next up** card counts down on both the Queue Display and the singer display's intermission view — a **Starts in M:SS** label plus a progress bar when the gap length is known. A show saved by an older version of KaraBooth does not record how long its pause interval is, so reopening it shows only the ticking **Starts in M:SS** text without the progress bar. The bar returns once the next pause interval is scheduled. The countdown disappears as soon as playback starts.

## Key & Tempo

Use **Add to Queue → Key & Tempo** to set either value just for that request. Blank fields inherit the saved recording or singer default. Enter 0 and 100 to override both with the original sound.

![Request settings in Add to Queue](qa/screenshots/add-to-queue-key-tempo.png)

During a song, use **Playback → Key & Tempo** or the transport button, even while paused. Choose −6 to +6 semitones and 75–125% speed in whole steps. Press Enter or move focus away to apply. All playable sources use these controls, including Party Tyme, KaraFun, TPV Kits, local and converted CD+G/LRC video, Dropbox, Google Drive, FTP, YouTube and Karaoke Nerds. Audio and lyrics follow the same clock. Source authorization and preparation still have to succeed.

![Live adjustments on a native kit](qa/screenshots/live-key-tempo.png)

The same controls are available through `karabooth-cli queue add VERSION_ID --key -2 --tempo 110`, `karabooth-cli key set -2` and `karabooth-cli tempo set 110`. Use `key status` to confirm the value and generation before saving.

Changes apply to the current performance. Pause, resume, seeking, and restarting the same turn preserve them. Stop or Skip releases them. **Reset** restores the original key or tempo, and the arrow beside it opens two save options. **Save Globally** sets a default for this exact recording on this installation. **Save for User** sets a default for the assigned solo singer and recording. A singer-specific value takes precedence. The defaults file lives in KaraBooth's local data folder and is separate from show archives and configuration exports.
