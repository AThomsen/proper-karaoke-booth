# The Proper Volume Karaoke Booth

KaraBooth is a desktop app for hosting karaoke. Find songs, manage singer rotation, accept requests and play karaoke on a separate singer display.

## Downloads

- [KaraBooth Desktop for Windows, Linux and macOS](https://release.thepropervolume.com/booth/)
- [KaraBooth 1.2.0 release notes and packages](https://release.thepropervolume.com/booth/v1.2.0/)
- [KaraBooth Mobile Karaoke for iPhone and iPad](https://apps.apple.com/app/id6838505810)
- [KaraBooth Mobile Karaoke for Android](https://play.google.com/store/apps/details?id=com.thepropervolume.karaoke)

## Hosting features

- Search local files, Karaoke Nerds, YouTube and service catalogs from one library.
- Manage singer rotation and optional singer assignments, save playlists, and star host picks.
- A host preview, customizable singer screen and bumper music between songs.
- Phone requests through remote sessions and optional local-network singer screens.

Desktop playback with a connected KaraFun or Party Tyme consumer Premium account is experimental. Dropbox, Google Drive and FTP/SFTP libraries prepare upcoming queued MP4s in the background. See the [source status](docs/source-status.md) for availability and limitations.

## Run from source

See the [installation guide](docs/installation.md) for prerequisites. Use the Node.js version pinned in the [build workflow](.github/workflows/release-build.yml).

```sh
npm ci
npm run build
npm start
```

Run checks with `npm run test:ci`. KaraBooth can prepare its own verified yt-dlp build. See the [media tool guide](docs/youtube-downloads.md#media-tool-setup) for FFmpeg and FFprobe setup.

## Screenshots

KaraBooth 1.3.0 on Windows and mobile web with fictional show data. The native mobile screenshots below are from 0.10.39.

### Host workspace · Dark mode

![KaraBooth 1.3.0 host workspace with a fictional song library, singer preview and rotation.](docs/screenshots/screenshot-booth-desktop-host-e0d92eb2b41e.png)

### Singer Display

![KaraBooth Singer Display with authored demo lyrics, current singer and upcoming rotation.](docs/screenshots/screenshot-booth-desktop-singer-46c012f70ac9.png)

### Live Queue preferences · Light mode

![KaraBooth Day-mode Preferences with Live Queue and room settings for a fictional host.](docs/screenshots/screenshot-booth-desktop-preferences-e8502de8000b.png)

### Add to Queue

![A sample request for Signal Test with the key lowered six semitones and tempo set to 110%.](docs/screenshots/screenshot-booth-desktop-queue-adjustments-dcdae44411e1.png)

### Key and tempo during playback

![Compact playback controls showing a six-semitone increase and a tempo of 90%.](docs/screenshots/screenshot-booth-desktop-live-adjustments-99637507e860.png)

### Incident Logs

![An expanded example incident with private host feedback and an option to draft a GitHub issue.](docs/screenshots/screenshot-booth-desktop-incidents-d831dc0a278b.png)

### Invalid Tracks

![A local recording marked invalid, with the option to restore it to search.](docs/screenshots/screenshot-booth-desktop-invalid-tracks-cbea7a95a7bd.png)

### Singer companion on mobile web

| Key and tempo | Live Queue |
| --- | --- |
| <img src="docs/screenshots/screenshot-booth-mobile-web-karafun-key-tempo-be58be22232e.png" width="240" alt="A sample KaraFun recording set one semitone higher at 95% tempo on a phone."> | <img src="docs/screenshots/screenshot-booth-mobile-web-queue-89a6f14ebcfd.png" width="240" alt="A singer sees the upcoming turn, estimated wait and their queued request."> |

| Notifications | Room and account |
| --- | --- |
| <img src="docs/screenshots/screenshot-booth-mobile-web-notifications-88d8557d9db6.png" width="240" alt="One unread song request in the singer notification drawer."> | <img src="docs/screenshots/screenshot-booth-mobile-web-room-menu-ea0c01017e1b.png" width="240" alt="The light room and account drawer with invitation, playlist and notification actions."> |

### Mobile companion on Android

| Song search | Song details | Playlists |
| --- | --- | --- |
| <img src="docs/screenshots/screenshot-booth-android-search-eab88efeb245.png" width="240" alt="KaraBooth Android Search with fictional matches for Midnight"> | <img src="docs/screenshots/screenshot-booth-android-song-details-06f40401ce63.png" width="240" alt="KaraBooth Android song details with actions for a sample karaoke track"> | <img src="docs/screenshots/screenshot-booth-android-playlists-584324442a37.png" width="240" alt="KaraBooth Android Playlists with fictional saved songs"> |

### Mobile companion on iPhone and iPad

Welcome screens from KaraBooth 0.10.39 running on iPhone 17 Pro Max and iPad Pro 13-inch simulators.

| iPhone | iPad |
| --- | --- |
| <img src="docs/screenshots/screenshot-booth-ios-iphone-welcome-20e184e6d5ab.png" width="240" alt="KaraBooth Welcome on iPhone 17 Pro Max (Simulator), with guest and sign-in options."> | <img src="docs/screenshots/screenshot-booth-ios-ipad-welcome-1a6b9bb7de07.png" width="240" alt="KaraBooth Welcome on iPad Pro 13-inch (Simulator), with guest and sign-in options."> |

## Documentation

- [Documentation index](docs/help.md). The desktop app opens the same guides from **Help → Documentation**.
- [Host guide](docs/host-workspace.md) · [Singer guide](docs/singer-guide.md)
- [Plain-language QA test guide](docs/qa/qa-test-guide.md)
- [Mobile singer companion](docs/mobile-app.md)
- [Sources](docs/source-status.md) · [Remote singer screens](docs/singer-screen-sharing.md)
- [Architecture](docs/architecture.md) · [Project work items](docs/project-work-items.md)
- [Automatic releases](docs/releasing.md)
- [Product specification](docs/product-specification.md) — the maintained source for generated planning documents.

## Contributing

Report bugs and request features in [GitHub Issues](https://github.com/thepropervolume/proper-karaoke-booth/issues). Read the [contribution guide](CONTRIBUTING.md) and [repository instructions](AGENTS.md) before submitting changes.

## License

The Proper Volume’s original Booth software is licensed under [MPL 2.0](LICENSE). See [licensing scope](LICENSING.md) and the separate [branding terms](TRADEMARKS.md).
