# Rehearsing a live show

Use the desktop build from `npm run build`. The scripts below use disposable profiles, generated signals and fictional accounts. The Party Tyme and KaraFun checks simulate provider responses and exercise the real desktop queue, singer renderer and audio processing. They require no subscription or show credentials.

| Windows and Linux Electron checks | Observed result |
| --- | --- |
| `node scripts/partytyme-adjustments-smoke.mjs` | Queue a recording at −6 semitones and 110%. The video starts, the output pitch changes to +6 on command and the playhead follows the change from 110% to 90%. Signing out pauses playback. |
| `node scripts/queue-edit-smoke.mjs` | Prepared video changes pitch and tempo independently. Measured pitch returns to its baseline, and the next song uses its own settings. |
| `node scripts/karafun-native-smoke.mjs` | Five synthetic stems use a common playback rate. Verify the pitch of the mix, stem gain, pause, seek, Previous and sign-out. |
| `node --import tsx scripts/tpvkit-native-smoke.mjs` | Queue and adjust an imported kit. Check mixer scrolling and lyrics, pause and seek, then stop the output clock. One incident is recorded and the same turn remains available after the pause. |
| `node --import tsx --test tests/main/show-timer.test.ts` | Cancel exactly between timer selection and dispatch. Cancelled work stays cancelled and the next timer runs. |

Windows used the desktop development build. Linux used Debian 13 under WSL with Xvfb, muted playback and Chromium's fallback audio timing. The default WSL audio clock also stopped during an initial run. The kit test injects the stopped clock explicitly to make the failure repeatable. Physical audio hardware, paid streams and venue conditions still need an independent sound check.

The Windows timer exception could be induced by clearing a selected timeout from a before hook. The resulting exception and both internal timer frames matched the report. The original show's triggering callback is unknown. The fix protects cancellable show timers without changing global timer behavior.

## Windows failure rehearsals

Run `node scripts/queue-edit-smoke.mjs` once for each value of the `KARABOOTH_SUPPORT_QA` environment variable. Clear it to run the standard video checks again.

| Value | Expected result |
| --- | --- |
| `preparation` | Three failed attempts on the same recording produce one incident. The next recording plays. [See the red alert](screenshots/incident-preparation-notice.png). |
| `stall` | Stop the active video clock for 30 seconds. The bad recording is skipped and the next one plays. [See the red alert](screenshots/incident-stall-notice.png). |
| `1` | Open the native menus, add feedback, reopen the log, exclude a recording and restore it to search. |

## Show menu and controller

`node scripts/end-show-menu-smoke.mjs` exercises a private desktop and a local CLI on a disposable profile. In both Windows and Linux runs, cancelling End Show left the queue intact, confirming it removed two unfinished turns and the completed song stayed in history after restart. The CLI refused an unconfirmed End Show. With the private controller stopped, the controller command reported unavailable, both link commands failed safely and their menu items were disabled.

The Linux captures show the actual Electron menus in an isolated Xvfb session. The private controller submenu was opened directly to keep the options legible. The Windows confirmation and shortcut examples use the native desktop.

[Show on Linux](screenshots/show-menu-linux.png) · [Controller on Linux](screenshots/show-menu-controller-linux.png) · [Playback on Linux](screenshots/show-menu-playback-shortcuts-linux.png) · [End Show on Windows](screenshots/end-show-confirmation-windows.png) · [Playback on Windows](screenshots/show-menu-playback-shortcuts-windows.png)

## Windows controls

[Party Tyme queue](screenshots/party-tyme-queue-adjustments.png) · [Live controls](screenshots/party-tyme-live-adjustments.png) · [Compact queue](screenshots/party-tyme-queue-compact.png) · [Compact live controls](screenshots/party-tyme-live-compact.png)

[Kit queue](screenshots/add-to-queue-key-tempo.png) · [Kit live controls](screenshots/live-key-tempo.png) · [Invalid Tracks](screenshots/invalid-tracks-compact.png) · [Incident Logs](screenshots/incident-logs-compact.png)

The compact captures use a 780 × 600 window at 140%. For room reconnection and guest continuity, see the [Live Queue recovery checks](live-queue-recovery-ui-2026-12-28.md).
