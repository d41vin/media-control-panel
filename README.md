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
- **Song identification:** name the song in the current tab with your own AudD key. History with notes, search, and CSV, JSON or text export.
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

Song identification uses **AudD**. Choose AudD in Settings and add your own AudD API key; no service is selected by default. New AudD accounts get 300 free requests, and after that it is a paid service. A short audio clip is sent to AudD only when you ask, and the key stays in your browser.

## Privacy

No accounts and no analytics. Volume boost is processed on your device. Audio data leaves it only when you ask to identify a song: a short audio clip is sent to AudD. Artwork and favicons load from the addresses the playing site provides.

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
npm test         # static checks and any provider tests
npm run harness  # behaviour tests against a mocked Chrome
npm run e2e      # end-to-end tests in real Chrome
npm run serve    # local media test pages on port 8080
npm run shots    # regenerate screenshots
```

Before changing speed, boost or mute behaviour, read [ARCHITECTURE.md](ARCHITECTURE.md).

## Licence and credits

[MIT](LICENSE). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

- YouTube cleanup selectors are based on [levelsio/superlevels](https://github.com/levelsio/superlevels) (MIT).
- [Inter](https://github.com/rsms/inter) font (OFL).
- Song identification uses [AudD](https://audd.io) with your own key.
