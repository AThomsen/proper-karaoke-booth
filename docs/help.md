# KaraBooth documentation

Use these guides to set up Booth, run a show and help singers join. The desktop help includes these guides for offline use.

Start with the [Installation Guide](installation.md) for desktop packages, media tools, updates and CLI setup.

Choose **Help → About** to see the product name, running version and publisher. **Help → About The Proper Volume** introduces the publisher and includes a **Visit Website** button. **Help → What's New** opens the latest release notes in your browser.

Open **Help → Resources**. **Download Mobile App** opens the store links and browser option for singers. **Download KaraStudio Desktop App** opens [KaraStudio downloads](https://release.thepropervolume.com/studio/).

Use [Sources → Filesystem](host-workspace.md#filesystem-sources) to add individual songs, scan subfolders or remove a directory from your library. See [Discover](host-workspace.md#discover) to browse genres, styles and moods.

## Run a Show

- [Host Workspace](host-workspace.md) covers setup, library search, playlists, singers and the workspace layout.
- [Preferences](preferences-reference.md) explains where to find settings, which changes save separately, and how to configure Home Assistant.
- [Queue Management](queue-management.md) explains singer rotation, approvals, holds, and reordering.
- [Playback Controls](playback-controls.md) explains starting the show, seeking, and recovering stalled playback.
- [Keyboard Shortcuts](keyboard-shortcuts.md) lists the defaults and explains how to change them.

## Set Up Your Library

- [Import Jobs](import-jobs.md) covers video and folder imports, progress, and error reports.
- [Sources and Accounts](source-status.md) explains which catalogs and folder connections can play songs and how to reconnect them.
- [Video Downloads](youtube-downloads.md) covers download tools, cache settings and retries.
- [CD+G and LRC Imports](cdg-import.md) covers paired lyrics and audio, ZIP imports, and lyric backdrops.
- [Filename Metadata Templates](metadata-templates.md) explains how Booth extracts titles and artists from paths.
- [Show Backups](show-database-safety.md) explains what to back up and how to restore a show.

## Invite Singers and Use the CLI

- [Singer Guide](singer-guide.md) explains how to join by room code or QR link, request songs and watch a shared singer screen.
- [Mobile Guide](mobile-app.md) covers the singer companion for phones and tablets, including accounts, room discovery, playlists and Now Playing.
- [Internet Sessions](internet-sessions.md) explains public rooms, permanent co-hosts, and room recovery.
- [LAN Singer Screens](singer-screen-sharing.md) covers sharing the lyrics display on the venue network.
- [Local API and CLI](local-control-api.md) explains CLI setup and available commands.

## Get unstuck

- [Troubleshooting](troubleshooting.md) walks through playback, downloads, account sign-in, internet rooms, installation and show recovery.

## When a track stops the show

Open **Show → Invalid Tracks** to hide a recording from search. Find it by title or artist, verify its source and choose **Mark Invalid**. This removes waiting turns for that recording. Stop an active song first. Another provider's copy remains available. **Restore to Search** brings the recording back without restoring old turns. Files and performance history are preserved.

KaraBooth tracks failed preparations during the show. Three failed loads for the same recording remove it. A decoder failure or 30 seconds without playback progress also triggers a skip and a red alert. Pausing, seeking, changing outputs and sleeping do not count as stalls. A connected singer with a compatible inbox can see a private message about a removed request. Check your drive, file and subscription before restoring the recording.

If the audio device clock stops for five seconds during KaraFun or TPV Kit playback, KaraBooth pauses the song and records an output incident. Check the device, then press **Play** to resume the same turn. The recording stays available. See the [failed preparation alert](qa/screenshots/incident-preparation-notice.png) and the [stalled recording alert](qa/screenshots/incident-stall-notice.png) for cases where the player skips a turn.

Open **Window → Show Incident Logs** to inspect the recording, room and affected performers when known. Use **Add Incident** to describe a problem, or expand an existing item to add private feedback and link a GitHub issue number. **Draft GitHub Issue** opens a public draft with the app version and platform. Review it before submitting. Private feedback stays on this computer.

In **Preferences → Updates & Support → Analytics**, you can share a count for new incidents. Windows Setup initially enables this for new profiles that choose **Share local show activity**. Each attempt includes only category, version and platform. The receiving service can see the network address. Unavailable means delivery could not be confirmed. KaraBooth never retries an old report. The incident database stays in the desktop profile, outside portable show files.

## Home Assistant controls and sensors

Under **Preferences → Integrations → Home Assistant**, enable additional controls only for a trusted paired installation. Use **Advanced Options** to open home-assistant.yaml and customize names and visibility. Choose **Edit → Reload Home Assistant Options** after saving. Private choices and confirmations stay on the host. See the [YAML example and permissions](local-control-api.md#choose-home-assistant-controls).
