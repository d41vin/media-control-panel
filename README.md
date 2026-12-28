# Media Control Panel

Every tab playing audio or video, in one Chrome popup.

| Dark | Light |
|---|---|
| ![Dark theme](screenshots/dark.png) | ![Light theme](screenshots/light.png) |

| Song identification | Settings |
|---|---|
| ![A matched song](screenshots/song-match.png) | ![Settings](screenshots/settings.png) |

## Features

- **Control every tab:** play, pause, seek, previous/next, loop, Picture-in-Picture, pause all and mute all.
- **Speed:** 0.25× to 16×, set globally or per page.
- **Volume:** per-tab volume, mute, and boost up to 600%.
- **Song identification:** name the song in the current tab. History with notes, search, and CSV, JSON or text export.
- **YouTube cleanup:** switches to hide Shorts, the home feed, related videos and end screens.
- **Away timer:** pause everything when you step away, or after a set time.
- **Appearance:** dark, light or system.

The YouTube switches and away timer are off by default.

## Install

Needs Chrome 123 or newer. No build step.

1. Clone or download this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.
4. Pin **Media Control** from the toolbar's puzzle-piece menu.

## Shortcuts

| Keys | Action |
|---|---|
| `Alt+Shift+Space` | Play/pause the pinned tab |
| `Alt+Shift+P` | Pause all |
| `Alt+Shift+M` | Mute or unmute all |
| `Alt+Shift+I` | Identify the song in the current tab |

Change them at `chrome://extensions/shortcuts`.

## Song identification

No service is selected by default. Choose one in Settings first.

- **Shazam** needs no key. It uses an **unofficial** endpoint that may break, limit requests, or be against Shazam's terms. Use it at your own discretion. An audio fingerprint is sent, not the audio.
- **AudD** is an official, paid API. Add your own key in Settings. New accounts get 300 free requests and it is paid after that. A short audio clip is sent to AudD only when you ask. The key stays in your browser.

## Privacy

No accounts and no analytics. Volume boost is processed on your device. Audio data leaves it only when you ask to identify a song, as described above. Artwork and favicons load from the addresses the playing site provides.

## Permissions

| Permission | Used for |
|---|---|
| Access to all sites, `scripting` | Controlling media on the page |
| `tabCapture`, `offscreen`, `activeTab` | Volume boost and song identification |
| `webNavigation` | Resetting per-page speed on navigation (Chrome words this as "Read your browsing history") |
| `storage` | Settings and song history, kept locally |
| `idle`, `alarms` | Away timer |

## Limits

- Boost and identification start on the tab you're viewing (a Chrome rule).
- DRM-protected, Web Audio-only and some embedded players can't be fully controlled.
- Previous/next works on YouTube, Spotify and SoundCloud.
- YouTube changes its pages often, so a cleanup switch may stop working.

## Development

Plain HTML, CSS and JavaScript. Tests need Node 22+ and Chrome.

```sh
npm test         # static checks and fingerprint test
npm run harness  # behaviour tests against a mocked Chrome
npm run e2e      # end-to-end tests in real Chrome
npm run serve    # local media test pages on port 8080
npm run shots    # regenerate screenshots
```

Before changing speed, boost or mute behaviour, read [ARCHITECTURE.md](ARCHITECTURE.md).

## Licence and credits

[GPL-3.0](LICENSE).

- Audio fingerprinting is a JavaScript port of [SongRec](https://github.com/marin-m/SongRec) (GPL-3.0).
- [Inter](https://github.com/rsms/inter) font (OFL).
