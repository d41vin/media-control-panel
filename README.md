# Media Control Panel

A Chrome extension that puts every tab playing media into one toolbar popup —
Chrome's own Global Media Controls, but stronger: a global playback speed with
per-page overrides, tab volume boost up to 600 %, pause everything, mute browser
tab audio, seek, per-tab volume, Picture-in-Picture, song identification,
optional YouTube cleanup switches, an opt-in away timer, and a keyboard command
surface. Built as pure HTML/CSS/JS: no framework, no build step, one bundled
font, nothing to compile.

**Implementation status.** v2.5 makes pause instant (a 3 s per-row hold ignores Chrome's lagging `tab.audible` after the element stops, and cards no longer reorder on play/pause), grows card art and the play button to 44 px, adds a per-track **Loop** control (with an injected, self-removing guard that clears our loop on video/URL changes, never clears a page-set loop, and suspends/restores around mid-roll ads), adds plain-text **notes** to song history (inline editor, search, CSV/JSON/text export, preserved across re-identification), and polishes the away-timer settings (Duration hidden while Off, mode-specific helper copy). Built on v2.4's optional YouTube cleanup switches and away timer, v2.3.1's song-identification polish, v2.1 and the integrated correction plans through 036. Current verification is in [Testing](#testing) below.

There are no accounts or analytics. Audio never leaves the device for the
boost: its processing is on-device. Song identification is the one explicit
exception: when you ask it to name a song, only the derived Shazam fingerprint
(or, with AudD, a short audio clip) is sent, never your real location. The
optional YouTube cleanup content script runs only on `www.youtube.com`, reads
the four cleanup switches from local settings (nothing is sent anywhere) and
hides nothing while they are off. Separately, the popup loads page-provided
mediaSession artwork and tab favicons from HTTP(S)/data URLs
without a same-origin restriction, so page-chosen or cross-origin image hosts
may receive those ordinary image requests. Persistent state is the pinned
target and the recently-playing list
(`chrome.storage.session`, cleared when the browser closes), preferences
(including Appearance, YouTube cleanup and away-timer choices), the global
speed, the song history, the optional AudD key, the last identification status
and the away countdown/notice (`chrome.storage.local`), per-page speed
overrides and the running identification
(`chrome.storage.session`, cleared on navigation or browser exit), and the
active boost state (`chrome.storage.session`; never restored after a browser
restart). Speed overrides are scoped to the
committed document of each tab and iframe — the current committed URL and
`documentId` of each tab (and iframe) are held in `chrome.storage.session`
(replaced on every navigation, cleared when the browser closes) because that
identity is what scopes per-page overrides and validates frame report
provenance; nothing is logged and nothing leaves the device except the
identification payload described above.

| Light | Dark |
|---|---|
| ![Light theme, two media cards](docs/screenshots/popup-light.png) | ![Dark theme, two media cards](docs/screenshots/popup-dark.png) |

| One card | Volume popover (Tab audio / Player audio) | Settings (light) | Settings (dark) |
|---|---|---|---|
| ![Single media card](docs/screenshots/popup-card.png) | ![Volume popover with the two audio truths](docs/screenshots/popup-volume.png) | ![Settings panel, light theme](docs/screenshots/popup-settings.png) | ![Settings panel, dark theme](docs/screenshots/popup-settings-dark.png) |

| Song match (light) | Song match (dark) | History expanded (light) | Empty history (dark) |
|---|---|---|---|
| ![Match card with artwork, plain text actions and song links](docs/screenshots/songs/match-art-light.png) | ![Match card in dark theme](docs/screenshots/songs/match-art-dark.png) | ![Expanded history row with note text, Add/Edit note, actions and Delete](docs/screenshots/songs/history-expanded-light.png) | ![No songs yet empty state](docs/screenshots/songs/empty-dark.png) |

The screenshots are captured from the **real toolbar action popup**
(`chrome.action.openPopup()` in a headed Chrome window), not from `popup.html`
in a tab. A CDP capture contains the popup's *content* surface; the bubble's
outer frame, shadow and window decorations are drawn by the browser and are
not part of the image. Regenerate them with `npm run shots`. The full
light/dark gallery of every Songs state is in
[`docs/screenshots/songs/`](docs/screenshots/songs/): idle, listening, matching,
match with artwork, match fallback (no/broken artwork), no match, nothing
audible, translated timeout / network / rate-limit / AudD / capture errors,
details expanded, history (collapsed, expanded with and without Shazam, single
row, export menu, clear confirm, filtered empty) and empty history; plus
Settings (default, saved AudD key with a last-match status, and error status,
each top and scrolled-to-identification). Each of the 32 states is captured in
light and dark. State shots seed the same `chrome.storage` data a real run
produces; the popup, CSS and rendering are the real action popup.

## Features (v2.5)

- **Media cards** — one rounded card per media tab: 44 px artwork (from the
  page's media session when available, a centred 20 px favicon or letter tile
  otherwise), media title, source, live position bar with times (or a LIVE tag
  on streams), and every everyday control directly on the card — no details
  panel to expand.
- **Card controls** — a transport row around the seek slider (previous →
  back 10 s → position/progress → forward 10 s → next), then a 44 px
  play/pause button with a 20 px icon (Alt+click solos the tab; state flips
  instantly on click — a 3 s hold ignores Chrome's lagging `tab.audible`
  after the element pauses, and cards stay in place instead of reordering on
  play/pause), previous/next track (YouTube, Spotify, SoundCloud — always in
  place, disabled where the site has no control, and mirroring the site's own
  disabled state where it exposes one), ±10 s, loop, tab mute (accent while
  muted), a volume popover (0–100 % in 5 % steps, element volume, plus two
  labelled state rows that keep the browser's tab mute and the page player's
  own mute apart — each its own toggle), a tab boost chip,
  Picture-in-Picture (video only), an overflow menu (pin target, switch to
  tab, close tab), and a per-page speed stepper. The volume and boost sliders
  also step with the mouse wheel while their popover is open. The controls
  row reads **Speed → Loop → Mute → Volume → Boost → PiP → More**, speed at
  the left edge and the media controls right-aligned; the row never wraps
  when the speed reset, boost chip and PiP are all showing.
- **Loop** — the loop button drives the primary media element's `loop`
  property, with state read back from `element.loop` in probe and ping (so
  YouTube's own right-click Loop is reflected). It is disabled on live
  streams, during `.ad-showing`, and when there is no element. Turning it on
  injects a self-removing page guard (the same injected, event-driven pattern
  as the speed manager) that owns only the loop this extension set: the loop
  belongs to the track it was turned on for, so a YouTube `v` change (or any
  URL change elsewhere) clears it even while the popup is closed, a loop the
  page set itself is never claimed or cleared, and mid-roll ads suspend then
  restore our loop once `.ad-showing` ends.
- **Global speed** — the command row under the header: 0.25×–16.00× in 0.25× steps,
  reset to 1.00×, persisted in `chrome.storage.local`. It is the default rate
  for media across tabs — including media that starts later, new pages, and
  dynamically inserted elements. While a policy is active, the (idempotent,
  event-driven) page manager is installed into **every open, injectable tab**,
  not just tabs detected as media tabs — a silent page opened earlier still
  gets the policy, so media it inserts later inherits it. At factory defaults
  (global 1.00×, no overrides) nothing is injected or polled. Enforcement also
  stamps the element's `defaultPlaybackRate`, so a site changing sources keeps
  the policy with no event handling at all. With no policy in force the card
  shows the site's actual observed rate ("Website-set rate") instead of
  pretending 1.00×.
- **Per-page overrides** — each card's speed stepper sets a page-specific rate,
  stepping from the rate currently in effect. Overridden pages keep their rate
  when the global speed changes; a **reset** button appears on the card to
  return to global. An override is scoped to the tab's committed DOCUMENT
  identity (`webNavigation.onCommitted`'s `documentId`): it survives popup
  close/reopen and same-document transitions (pushState and hash changes), and
  is removed by any real navigation — including a hard reload of the same URL,
  which is a new document — and on tab close.
- **Native player changes are respected** — if a site's own player changes the
  playback rate (a user picking 1.5× in YouTube's menu, or site JS), the
  extension adopts that rate as the page's override instead of fighting it.
  A player's own **initialization** write is different: YouTube (and similar
  players) set the media to 1.00× while taking over a new video, so a short
  event-driven settling window after attach/load/play treats those writes as
  setup and re-applies the page policy instead of adopting 1.00×. A change
  made once the media has settled is still adopted as the user's choice.
  This works for media inside iframes too: the manager runs per frame, and a
  report is validated against the committed document of the frame it came
  from (a current iframe document is accepted; a replaced one is rejected),
  while the override itself stays scoped to the tab's top-level document.
  Website-exact rates are preserved (1.10× stays 1.10×, never snapped to the
  0.25× grid).
- **Two audio truths, kept apart** —
  **Tab audio** is the browser-level mute state (`tab.mutedInfo`, controlled
  through `chrome.tabs.update`; the card speaker, the popover's "Tab audio"
  row, the header's **Mute all** and `Alt+Shift+M` all drive it). While a tab
  is boosted, the capture pipeline owns an additional mute state (Chrome can
  revert a browser tab mute on a captured tab) and the popup shows the
  effective result of both.
  **Player audio** is the website player's own mute state: the media
  element's `muted` for generic pages, and the YouTube player's own state
  through its internal methods for youtube.com. The volume popover shows both
  states side by side with their own toggles. A native player mute or volume
  change reaches the popup through observation (open cards track it; the
  volume popover keeps tracking even for paused media while open, and fires a
  fresh read when opened — never a stale snapshot). Neither state can reverse
  the other.
- **Player-owned state synchronization (YouTube)** — two different
  synchronization mechanisms exist, and they are not interchangeable:
  *generic element-level* control writes the media element's `volume`/
  `playbackRate`/`muted`, and the browser's standard `volumechange`/
  `ratechange` events carry that to any site that listens (no adapter); and
  *player-owned* control, needed when a player keeps its own UI/model and
  ignores element writes. On youtube.com the adapter uses feature-detected
  methods on the first-party player's **internal `#movie_player` interface**
  to drive its speed, volume and mute UI, and reads the player's own mute and
  volume state for the popup. These methods are **not the official YouTube
  IFrame Player API** — they are undocumented internals and YouTube may
  change them; the adapter detects their absence and falls back to the
  element, which always works but may not move the site's own UI. The sync is
  host-gated, compare-only and runs in the page's MAIN world; a settled
  player sees zero writes; a player that clamps its menu (YouTube shows at
  most 2.00×) cannot drag the actual media rate down, and the card displays
  the element's real rate. Spotify and SoundCloud expose no reliable public
  player API for this, so their native UI synchronization is not supported —
  their cards stay truthful through element reads.
- **Tab volume boost** — amplification from 100 % (unity) to 600 % in 10 %
  steps for **the tab you are viewing**, built on `chrome.tabCapture` + an
  offscreen document with a Web Audio `GainNode` and a soft limiter. The
  capture API's documented rule is that a target tab must carry the
  `activeTab` grant (declared in the manifest; invoking the toolbar action
  grants it to the tab in front of you), so boost controls are enabled on that
  tab's card (other cards show a truthful disabled state). Boost is a
  **per-tab setting**: Chrome's capture stream continues across page
  navigations, so the boost lasts through same-document SPA transitions,
  full reloads, and even navigation to another origin until you reset it to
  100 %, close the tab, or the stream ends. Distinct from element volume and
  from tab mute. State is always truthful (no fake "active" after a browser
  restart or a vanished pipeline). Every capture start carries a per-tab
  **request id** checked after every asynchronous stage (offscreen creation,
  stream-id fetch, forwarding, `getUserMedia`, AudioContext init, graph
  build): reset/stop cancels a pending request, while navigation deliberately
  does not cancel it; a late cancelled stream is dropped (tracks stopped, no
  graph, no result), and request-scoped stops cannot tear down a restarted
  pipeline. The worker prepares the offscreen consumer before obtaining the
  short-lived, single-use stream ID. An **end-to-end startup deadline** (12 s, armed when the request
  begins) converges a hung capture to a truthful error. Failure paths release
  everything: tracks, partial nodes, an unused AudioContext, pending state,
  and the offscreen document itself when no pipeline remains (the error state
  also closes it on its auto-clear).
- **Song identification** — the note button in the header (or `Alt+Shift+I`)
  names the song in the current tab: capture in the offscreen document,
  Shazam-compatible fingerprinting at 4/8/12 s, first match wins. Stored
  results are shown only on the tab URL that produced them and expire after
  five minutes (running states stay visible). A match card has a 56 px
  artwork tile (with a note-icon fallback), title/artist/album hierarchy,
  Copy (primary) and Listen again, then equal-width plain-text YouTube /
  Spotify / Apple Music / Shazam links. Every result lands in the Songs
  history (one rounded list, dated meta line, search including notes, CSV
  with UTF-8 BOM / JSON / text export, rate-corrected Source links, one
  plain-text note per entry, delete, clear all). A re-identification that
  updates an entry keeps its note.
  Provider requests time out after 10 s and errors use plain-language copy
  with raw details behind Details. Optional AudD with your own key. Shazam's
  endpoint is unofficial; AudD is official and receives a short clip. See
  [Song identification](#song-identification).
- **YouTube cleanup (off by default)** — Settings → **YouTube** has four
  switches:
  - **Hide Shorts** — hides Shorts shelves, sidebar and mini-sidebar entries,
    Shorts in search and subscriptions, and channel Shorts tabs. It does not
    use a blanket `ytd-rich-shelf-renderer` rule. Shorts links (`/shorts/ID`)
    open as `/watch?v=ID` with `location.replace` so Back does not loop; the
    content script handles YouTube's `yt-navigate-start` / `yt-navigate-finish`
    in-page navigation.
  - **Hide home feed** — home recommendations and category chips only; search
    and subscriptions stay.
  - **Hide related videos** — recommendations beside and below the player;
    playlists, live chat and the description stay.
  - **Hide end screens** — end-of-video cards, the suggestion grid and
    info-card teasers. Player controls (including `.ytp-next-button` and
    `.ytp-prev-button`, which the next/previous adapters use) are never
    hidden.

  A content script for `*://www.youtube.com/*` runs at `document_start`, reads
  settings and reacts to `storage.onChanged`, so switches apply without a
  reload. A static stylesheet is keyed off `data-mcp-hide-*` attributes on
  `<html>`; all four switches default off. Starting selectors are credited to
  levelsio/superlevels `unhook.js` (MIT) and were checked/extended against live
  YouTube (see the verification table and caveats).
- **Away timer (off by default)** — Settings → **Away timer** offers **Off** /
  **When I'm away** / **After a set time** and, while a mode is selected, a
  duration of **15** / **30** / **60 min** or **Custom** hours (0.5–12,
  step 0.5, validated; invalid stored values fall back to default). The
  helper text matches the mode: Off `Pause everything automatically.`, When
  I'm away `Watching without touching the mouse or keyboard counts as away.`,
  After a set time `Pauses when the time is up, whether you're here or not.`
  **When I'm away** uses `chrome.idle` with a
  60 s detection interval: on idle it sets one `chrome.alarms` alarm for the
  rest of the duration (duration minus 60 s); becoming active clears it, and
  locking pauses at once. **After a set time** is one countdown starting when
  chosen, pausing whether or not you are there; choosing a new duration
  restarts it, and firing sets the mode back to Off. “Pause” is the existing
  shared Pause-all path (never mute, close tabs or auto-resume). Countdown
  state and alarms survive worker suspension (state in storage, alarms instead
  of `setTimeout`); browser startup clears any countdown (and the one-shot
  time mode). While a countdown runs the popup shows a thin row under the
  command bar — `Pausing at 11:40 PM · Cancel` — and after a When-I'm-away
  pause shows the one-time dismissible `Paused while you were away`.
- **Pause all / Mute all** in the header; Pause all turns into **Resume** and
  plays back exactly the tabs it paused (tracked per element, never every
  paused tab), and Mute all flips to Unmute all right after the command.
  Mute all only affects browser tab audio — player mute states are never
  touched by it.
- **Pinned target** — mark one tab (accent card border) and toggle its
  playback from the keyboard without opening the popup.
- **Settings** — the gear opens device-local preferences: **Appearance**
  (System / Light / Dark, applied immediately to the popup, cards, popovers
  and disabled controls), **auto-pause on open**, the **playing-count badge**,
  whether **paused media tabs stay listed**, and the real pause-all / mute-all
  shortcut bindings from `chrome.commands.getAll()` (or `Not set`) with a
  **Change** button opening `chrome://extensions/shortcuts`. **YouTube** holds
  the four cleanup switches. **Away timer** holds the mode, duration (hidden
  while Off) and custom-hours field, with mode-specific helper text (Off
  `Pause everything automatically.`, When I'm away `Watching without touching
  the mouse or keyboard counts as away.`, After a set time `Pauses when the
  time is up, whether you're here or not.`). **Song
  identification** holds the service choice, the AudD key (Enter saves, a
  brief `Saved` confirmation, Remove), the last-status line (`Last match:
  Midnight City, 10:56 PM` or one plain error sentence) with **Try now**, and
  the identify shortcut's real binding with its own Change button. Stored in
  `chrome.storage.local`; nothing leaves the device.
- **Views and focus** — the gear and note buttons toggle their views the same
  way; opening a view focuses its Back button and leaving returns focus to the
  button that opened it. `Esc` closes an open popover/menu/note editor/expanded
  song first, then returns from Songs or Settings to the media list.
- **Keyboard** — `↑`/`↓` move between cards, `Home`/`End` jump, `←`/`→` seek
  ±10 s on the focused card. While a slider has focus, all four arrows adjust
  the slider. Everything also stays reachable with `Tab` alone.
- **Keyboard commands** (remappable at `chrome://extensions/shortcuts`):
  - `Alt+Shift+Space` — play/pause the pinned target
  - `Alt+Shift+P` — pause media in every tab that has any
  - `Alt+Shift+M` — mute browser tab audio everywhere audible / unmute what this extension muted
  - `Alt+Shift+I` — identify the song playing in the current tab
- **Playing-count badge** — the toolbar icon shows how many tabs are making
  sound, like Chrome's own media icon. While identification runs it shows `…`
  even when the playing-count badge is off; a shortcut-started run shows `✓`
  on a match or `!` otherwise for 4 s, then restores the count.
- **Appearance** — System follows the OS/browser; Light and Dark force the
  token set on the whole popup surface. System is the default.

## Song identification

The note button in the header (it toggles the view, like the gear) identifies
the song in the current tab and opens the Songs view; the history lives there
too, newest first, with search and CSV / JSON / text export. One rounded
history container holds hairline-separated rows; meta lines use 11 px muted
text with time for today, `Yesterday`, then dates (`Dec 14`, with a year when
different). Collapsed rows with a note show its first line below the meta line
at 11 px muted, truncated; the expanded row shows the whole note with line
breaks preserved. An expanded row shows a three-column grid of equal plain-text
buttons (Copy, YouTube, Spotify, Apple Music, Shazam when available, Source),
then one line with **Add note** / **Edit note** on the left and **Delete**
right-aligned in danger red. Editing opens a 3-row, 500-character textarea
below the actions with **Save** and **Cancel**; Ctrl/Cmd+Enter saves, `Esc`
closes only the editor, and saving an empty note removes it. Notes are plain
text rendered with `textContent`, searched with the other fields, exported in a
CSV `Note` column (same formula guard), JSON and Copy as text, and preserved
when a re-identification updates the entry; edits save through the same
serialized history path as Delete and a re-render never drops the draft or
focus. With no history, Search,
Export and the footer are hidden and the empty state reads `No songs yet` +
`Press the note button while something is playing.` Broken or missing
artwork falls back to the letter tile in history and the note-icon tile in the
match card.

`Alt+Shift+I` identifies the current tab without the popup. The toolbar badge
shows `…` while a run is active — even when the playing-count badge setting is
off — and after a shortcut-started run shows `✓` for a match or `!` otherwise
for 4 s before restoring the playing count. Opening the popup within 60 s of a
shortcut invocation lands on the Songs view (without auto-starting another
run).

How it works: the service worker coordinates, the offscreen document captures
the current tab (or taps an existing boost chain without a second capture),
and a 16 kHz AudioWorklet turns the stream into PCM. The worker fingerprints
the same growing buffer at 4, 8 and 12 s with the Shazam-compatible algorithm
in `extension/lib/signature.js` (a SongRec port), stops at the first match and
records the result. Zero-peak audio is "Nothing audible" and is never sent.
A boost started during identification cancels it (boost wins) and releases its
tracks first. Running state is mirrored in `chrome.storage.session`, so the
popup can close mid-listen; a stored result/error is shown only when its
`sourceUrl` matches the tab's current URL and it is less than 5 minutes old
(running states are exempt). History is `chrome.storage.local` `songHistory`
(1000 max, deduped per tab+song within 10 minutes, optional plain-text `note`
per entry preserved across that dedupe); the recorded Source
position subtracts the captured audio duration × playback rate from the
match-time position, floored at 0, so YouTube `t=` links land near the match.

The Songs view keeps one status card in one slot: idle (`Identify this tab` +
Listen), listening/matching, a match, or an error. A match card uses 56 px
artwork, a 15 px/590 title, 12 px muted artist and 11 px muted album; Row 1 is
Copy (primary) and Listen again, Row 2 is an equal-width text-button grid
(YouTube, Spotify, Apple Music, and Shazam only when the provider returned a
link). Errors show a title, one plain sentence, Retry, Try with AudD when a
key is saved and the service wasn't already AudD, and Details for the raw
message. Translated cases include request timeout, network failure, HTTP 429
(`Shazam is limiting requests. Try again shortly.`), an active capture stream
(`Something else is capturing this tab.`), an uninvoked extension
(`Open Media Control while on this tab, then try again.`) and
browser-protected pages (`Chrome doesn't allow listening to this page.`).

- **Shazam** (default) is unofficial: the endpoint has no public
  documentation or support, it may break, rate-limit or reject requests at any
  time, and using it may be against Shazam's terms of service. Use it at your
  own discretion. It receives only the audio fingerprint (hashed peaks), the
  fixed placeholder geolocation and `UTC` — never audio or your real location.
- **AudD** is the official option and needs your own API key (Settings → Song
  identification; Enter saves and shows a brief `Saved`, stored in this
  profile only, never logged or exported). It receives a short 16 kHz WAV clip
  and is charged per request, so it is never used automatically: the popup
  offers "Try with AudD" for a Shazam service error, no-match or silent result
  only when a key is saved, and AudD itself gets one attempt at 12 s.
- **Timeouts** — both provider requests use a 10 s `AbortSignal.timeout`, and
  timeout/network failures (including while reading the response body) land as
  a service error (`Shazam request timed out` / `AudD request timed out`), never
  as `Capture timed out`; the Settings status line shows a plain sentence for
  the same outcomes.
- **Exports** — CSV starts with a UTF-8 BOM so Excel reads non-Latin song names
  correctly, quotes every field and prefixes `= + - @` values with an
  apostrophe; its columns are Title, Artist, Album, Identified at, Source URL,
  Link and Note. JSON is the public entry array (including `note`); Copy as
  text copies readable lines including the note when present.

## Install (unpacked)

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select the
   `extension/` folder.
2. **Pin the icon**: click the puzzle-piece menu in the toolbar and pin **Media Control** —
   Chrome keeps new extensions hidden behind it (this is Chrome behavior, not a bug).
3. Click the toolbar icon. For private windows also enable **Allow in Incognito** on the
   extension card.
4. Optional: `npm run icons` regenerates the icon set (pure Node, no dependencies).

Note on shortcuts: Chrome may leave a command unassigned if another app or the OS took
the key. Check `chrome://extensions/shortcuts` — every command is remappable there.

## Try it

`npm run serve`, open <http://localhost:8080/test/media-page.html> (two remote videos, a local
tone, a remote mp3, a cross-origin YouTube embed and a live canvas video), then open the popup.
For the UI without Chrome at all: <http://localhost:8080/test/popup-mock.html> runs the real
popup against a mock browser; <http://localhost:8080/test/background-mock.html> asserts the
command matrix plus the speed-policy and boost state machines.

The browser-based commands below require **Node.js 22+** (they use Node's global `WebSocket`).

- `npm test` — static checks (module syntax, manifest sanity incl. the
  document_start YouTube content script and idle/alarms permissions, icons,
  references, YouTube cleanup selectors/attribute/player-control guards,
  settings defaults and custom-duration normalization, a guard that injected
  functions — including the loop guard — stay serialization-safe, media
  collection copies in sync, and the Shazam fingerprint regression: fixed peak
  count and SHA-256 on a deterministic signal).
- `npm run serve-check` — verifies the loopback fixture server's Host validation, fixture-only
  file exposure, documented imports, and MIME/content behavior; refuses an occupied test port.
- `npm run harness` — runs separate mock groups in headless Chrome (Edge via
  `MCP_BROWSER=edge`): the background command/speed/boost/away-timer page, three
  fresh-module restart/cold-race pages (five cold-race assertions plus four
  live-document and three absent-document restart assertions), and popup mock
  groups. They cover command/speed/boost/away-timer state (all three modes, lock,
  active-again, cancel, custom-duration validation, settings defaults, browser
  startup), document/revision/frame lifetime, delayed startup cancellation,
  restart reconciliation, adapter metadata/state, popup races and UI behavior,
  plus v2.5 checks: stale-`audible` pause hold and later external resume, failed
  command rollback, 44 px art/play and 20 px favicon geometry, loop button
  order/size/icon/state/disable/wrap and element truth, injected loop guard
  URL/v-change/ad/page-owned-loop/self-removal behavior, and song-note preview,
  editor, draft/focus preservation, search and export. This describes source
  coverage, not a current run or a combined assertion total; fresh-module
  restart mocks are not real workers.
- `npm run youtube-check` — real-site script on youtube.com in headed Chrome
  (needs internet; Edge via `MCP_BROWSER=edge`): asserts element/player/popup
  mute state across extension/native, active/background and activation paths;
  tab-vs-player independence; actual element rates at 2× / 2.5× / 4× / 8× / 16×;
  and the popup's applied-rate readout. A labelled playlist scenario checks real
  Previous/Next identity and disabled-state reconciliation where setup permits,
  with explicit SKIP outcomes. It also checks the four v2.4 YouTube cleanup
  switches on live YouTube (signed out): off-by-default and live
  `storage.onChanged`, home feed vs search, search Shorts shelves/lockups and
  mini-sidebar, `/shorts/ID` → `/watch?v=ID` (direct and `yt-navigate`),
  related hidden while description/playlist/live chat stay, end screens hidden
  with player controls intact, channel Shorts tab/shelf, and playlist
  next/previous with all cleanup switches on; selectors not observable signed
  out are explicit SKIP/notes. It records diagnostic volume/menu state but does
  **not** assert YouTube's visual volume indicator or speed-menu synchronization;
  those are manual checks #45b/#45c.
- `npm run e2e` — launches real Google Chrome (via CDP; branded Chrome 137+ ignores
  `--load-extension`, so the unpacked extension is loaded through the DevTools `Extensions` domain
  after connect; Edge via `MCP_BROWSER=edge`), opens the popup as an extension page,
  and drives the end-to-end matrix: detection, titles, play/pause/resume, exclusive playback,
  seek, volume, the global and per-page speed policy, mute (browser state and icon sampled over
  3 s, with an unmute-event check), global actions, badge, pin, boost plumbing and gating,
  override persistence, adapters (host selection plus hidden/aria-disabled/disabled/absent site
  buttons), keyboard navigation and 5 % slider steps, settings, appearance (System/Light/Dark
  rendering, persistence and frame-gap geometry), two-way synchronization with site players
  (native volume/mute/speed changes reaching the popup readouts, extension changes reaching a
  listening site's UI, tab-audio vs player-audio independence, popup-reopen freshness, a
  private-player stub whose UI only follows its MAIN-world API — clamping, idempotence and
  feature-detection included) — plus a 16-step deterministic speed-regression matrix (test/speed-suite.html,
  generated 180 s tones, no network): global application and `defaultPlaybackRate` stamping,
  a tab opened AFTER the global speed is chosen, a player's 1.00× initialization write
  re-stamped instead of adopted, native-ratechange adoption, SPA video changes keeping the
  override through the player's next-video setup, repeated SPA replacement both under an
  override and after reset-to-global, native 1.00×/1.10× respect and off-grid stepping, rapid
  global/page changes, media ending mid-command, popup reopen cycles, managed tabs outside the
  candidate list, full-navigation cleanup, same-URL reload clearing the override (documentId),
  hash-only changes keeping both the override and the applied rate, an iframe native change
  adopted as the page override (with child-frame navigation keeping the top-level override and
  top-level navigation clearing it), and a silent tab receiving global speed for dynamically
  inserted media (then returning to normal after reset).
- `npm run verify-capture` — opens a real headed browser window and probes what the capture API
  actually allows (popup click flow, a reset → restart cycle with real mouse input, a real
  active boost across same-tab and cross-origin navigation, and a reset after navigation, then
  raw `getMediaStreamId` checks); records the outcome without asserting it.
- `npm run shots` — regenerates the README screenshots and the full light/dark
  Songs-state + Settings gallery from the real action popup
  (`chrome.action.openPopup()` in a headed window; CDP captures the popup
  content, not the browser-owned bubble frame). State shots seed session/local
  storage with the same shapes real runs write, including a note on the
  expanded-history seed.

### Testing

Everything runs against an isolated temporary browser profile — never your normal
browser profile. The test rigs default to Google Chrome (Edge via `MCP_BROWSER=edge`),
checking both standard system locations and per-user installs under `%LOCALAPPDATA%`.
For a custom install, set `MCP_BROWSER_PATH` to an existing `chrome.exe` or `msedge.exe`;
it must match `MCP_BROWSER` when that is set, or its filename selects the family otherwise.

### Current verification status — 2026-12-26

| Command / layer | Current status |
|---|---|
| `npm test` | **Passed** in v2.5: static checks, storage/message contracts (16 storage keys, 31 message types, `identifyShortcutAt`, loop-check + history-note messages, no brand assets or `mcpIdentify` hook), YouTube cleanup manifest/selector/attribute/player-control guards, v2.4 settings defaults and custom-duration normalization, serialization guards (17 injected functions incl. `installLoopGuard`, collection copies 10+1+1, site-button checker 2), and the Shazam fingerprint regression |
| `npm run harness` | **Executed on Chrome 159.0.8154.113: all mock pages pass**, including background-mock (PASS 153; v2.4 coverage plus v2.5 note/export/re-identification/history-note-message checks), restart pages (5/4/3), and popup mock v2.5 checks (stale-`audible` pause hold + external resume + failed-command rollback, 44 px art/play/favicon geometry, loop button order/size/icon/state/disable/no-wrap/element truth, injected loop guard URL/`v`/ad/page-owned/self-removal behavior, song-note preview/editor/draft-focus/search/remove, away helper/duration states, and the deterministic broken-art fallback). v2.4/v2.3.1 coverage remains included |
| `npm run e2e` | **Executed in v2.5 on Chrome 159.0.8154.113: PASS=163 FAIL=8 SKIP=13 (TOTAL=184).** The 8 failures are the persistent pre-existing popup-observation (2 native/extension speed readout cases) and current-primary (6 cases) failures; the timing-sensitive clamp-window check passed in this run. The 13 skips are the headless audibility/capture gates plus the unavailable `ServiceWorker` CDP domain. v2.5 loop/notes/pause-hold behavior is covered by `npm run harness` |
| `npm run shots` | **Executed in v2.5**: regenerated the README screenshots and the full Songs/Settings gallery from the real action popup (70 PNGs total), including the 44 px card art/play, loop control, away-timer settings and a seeded history note in the expanded history shot |
| `npm run e2e:headed` | **Not run**; toolbar capture grant remains manual (#59d) |
| `npm run youtube-check` | **Not rerun in v2.5.** Last v2.4 run (Chrome 159.0.8154.113, headed, fresh temp profile, signed out): 29/29 real-site checks passed with 4 explicit SKIPs (`.ytp-ce-element` absent on the tested video; `ytd-live-chat-frame` not mounted signed out; signed-in-only checks; playlist no-Previous setup limitation). Real-site v2.5 manual pause/loop results are in the `Real YouTube v2.5 manual check` row below; YouTube cleanup coverage is unchanged |
| `npm run verify-capture` | **Not rerun in v2.5**; toolbar grant, audibility and audio quality stay manual |
| `npm run serve-check` | **Passed** in v2.5 (all 58 loopback fixture-server checks) |
| Real-popup Copy / export | **Verified in unit/harness coverage in v2.5**: Copy writes `Artist – Title`; CSV has a UTF-8 BOM, quoted fields, formula defusing and the Note column; JSON is the entry array including `note`; Copy as text includes notes |
| Real YouTube v2.5 manual check | **Executed on Chrome 159.0.8154.113 (headed, fresh profile, signed out)** on `watch?v=aqz-KE-bpKQ`: pause flipped the icon/equalizer/`.paused`/Pause-all synchronously and stayed paused 350 ms later while `chrome.tabs.get().audible` still reported true (the stale-audible case), then resume restored playback; Loop set `video.loop = true` and showed `.on`/`aria-pressed="true"`; on a 19 s video (`watch?v=jNQXAC9IVRw`) it completed a full 0 → 19.02 s → 0.02 s replay from start to finish with Loop on; on the Official Blender playlist, enabling Loop, closing the popup and clicking Next changed to the next video id with `video.loop === false`; a YouTube ad appeared after that switch and the Loop button was disabled with `Loop disabled during ads`. Mid-roll ad suspend/restore while our loop remains active was not forced on real YouTube (covered by the injected-guard harness test) |
| Edge | The extension itself was not loaded in Edge in this pass; Edge remains an optional, unverified secondary target |

Historical evidence, not current release verification: independent E2E runs
reported 134/134 for plans 022 and 036 using Chrome 157.0.8103.79. One older
post-plan-023 run reached 134/135 then timed out awaiting primary-fixture
duration readiness before its MIME adjustment and was never rerun. An older
real-YouTube baseline reported 13/13 plus one explicit playlist SKIP; the older
capture probe refused for missing `activeTab`/Chrome-page messaging. An older
screenshot rig failed with `Cannot read properties of undefined (reading
'session')` before this pass repaired it. See REVIEW-STATUS.txt for
independently sourced historical browser metadata; no current
executable/version pairing is claimed.

The harness runs real `background.js`/`popup.js` against `chrome.*` mocks (no
installed extension or live-site proof). E2E loads the unpacked extension and
uses an extension-page popup. The YouTube script checks actual site/player state
only where asserted; it does not automate visual menu/volume-indicator or
hearing checks. Screenshot generation is a separate real-action-popup rig.

## Why it's light

While the popup is closed the extension has sleeping event listeners (badge +
keyboard commands), plus a small YouTube cleanup content script that runs only
on `www.youtube.com` (reads the four switches; with all switches off it hides
nothing and only removes its own attributes) and event-driven page managers
while a speed policy needs enforcing or an extension-owned loop is active.
There are **no other persistent manifest
content scripts**; active-policy managers are injected (`chrome.scripting`)
across **every open injectable tab plus previously managed tabs**, not only
detected media tabs, so silent pages and tabs no longer listed receive
policy/teardown; the loop guard is injected only into the frame where the user
turned loop on and removes its listeners, observer and global as soon as that
loop ends or the track changes. Managers use media/load listeners and
mutation-scoped observation rather than polling, and disconnect when no policy
remains. The
away timer uses `chrome.idle` (with a 60 s detection interval set while When
I'm away is selected) and one `chrome.alarms` alarm only while a countdown is
running — never a polling loop or `setTimeout`. At factory defaults nothing is
injected or polled by the speed policy, no loop guard exists, no alarm is
created, and the offscreen
audio document is torn down when no boost/pending reservation needs it.

Detection uses `tabs.query`; control injection is on demand. While the popup is
open, cards normally ping once per second only while media is **playing**, but
the **volume popover also pings paused media while it is open** to keep native
volume/mute state current. Total unpacked size is about 600 KB including the
bundled font and icons — measure with `du -sb extension` (the whole repository,
docs, the full screenshot gallery and test fixtures included, is about 4.7 MB).

Permissions, exactly:

| Permission | Why |
|---|---|
| `scripting` | inject the control functions and the conditional speed manager into media tabs; read the playback position for identification history |
| `storage` | settings (incl. YouTube cleanup and away timer) + global speed + song history + AudD key + away countdown/notice (local); pinned target, recent list, page overrides, boost state, identification state (session) |
| `tabCapture` | capture the audio of a tab you explicitly boost or identify, for local gain processing or fingerprinting |
| `offscreen` | host the offscreen audio document while a boost or identification is active |
| `activeTab` | the documented grant `tabCapture.getMediaStreamId({targetTabId})` requires on the target tab; invoking the toolbar action grants it to the viewed tab (no install-time warning) |
| `webNavigation` | tell a committed navigation (override cleared) from a same-document transition (override kept); supplies the `documentId` that scopes overrides |
| `idle` | Chrome's idle/lock detection for the opt-in When I'm away timer (`chrome.idle.setDetectionInterval(60)`) |
| `alarms` | one-shot countdown scheduling for the opt-in away timer; no polling or `setTimeout` |
| `<all_urls>` (host) | `executeScript` into arbitrary tabs; also unlocks tab titles |

No `tabs` permission — audible/muted state is free, and host permissions already unlock titles.
`webNavigation` carries Chrome's "Read your browsing history" install warning; the extension
consumes top-frame commit/history events to scope speed overrides to the right document, and
subframe commit events to validate which frame's document a native speed report came from
(iframe media). The committed URL + documentId of each tab and iframe is held in
`chrome.storage.session` (replaced per navigation, cleared when the browser closes); nothing
is logged and nothing leaves the device.

**Boost privacy and targeting**: tab capture starts only from your click on a specific tab's
boost control, and the platform restricts capture targets to tabs with the `activeTab` grant —
the tab you are viewing when the popup opens (the browser enforces this; `npm run
verify-capture` records its exact refusal message otherwise). The popup's click reaches the
service worker as an extension message (gestures ride along), the worker obtains the one-time
stream id and hands it to the offscreen document — the docs-blessed consumer path. The stream
is processed through a local Web Audio graph (gain + limiter) and released on reset. Nothing is
recorded, buffered, uploaded, or shared — there are no remote endpoints at all. While a tab is
captured the browser shows its standard recording indicator; the captured tab's audio is
redirected through the graph (at 100 % gain it is unity — which is why no pipeline is ever
created at 100 %, and moving back to 100 % stops it).

## Design

Linear's quiet neutrals with one burgundy accent: an 8 px grid, 1 px hairlines,
12 px-radius cards on a 440 px stage. Burgundy only ever marks live or chosen
state (playing, muted, boosted, overridden, pinned, focused); coral is reserved
for destructive or failed actions. Inter Variable is bundled with the extension
(OFL, never a CDN) with the system UI stack as fallback. The full token set,
component vocabulary and interaction specs live in
[docs/DESIGN.md](docs/DESIGN.md).

## Architecture

```
extension/
  manifest.json    MV3 — scripting+storage+tabCapture+offscreen+webNavigation+idle+alarms,
                   <all_urls>, YouTube content script at document_start, 4 commands
  popup.html/css/js  the whole UI (media list, Songs, Settings views, away countdown/notice); exists only while open
  background.js    badge + keyboard commands + speed policy authority + boost routing
                   + identification coordination (capture, attempts, history) + away timer
  content-youtube.js  YouTube cleanup switches -> html attributes + /shorts/ID redirect
  youtube-cleanup.css static YouTube cleanup rules keyed off html attributes
  lib/page.js      injected functions (probe/ping/toggle/pause/seek/volume/mute/loop/PiP)
  lib/manager.js   injected page-level speed manager (event-driven, self-removing)
  lib/loop.js      injected per-track loop guard (event-driven, self-removing; ad suspend/restore)
  lib/speed.js     shared speed model: range/stepping/format + storage helpers
  lib/adapters.js  per-site capabilities: next/prev track (YouTube, Spotify, SoundCloud)
                   + YouTube private-player sync (MAIN world, host-gated, feature-detected)
  lib/settings.js  settings model shared by popup, background and content script
                   (chrome.storage.local); includes YouTube cleanup + away timer validation
  lib/identify.js  shared identification model: history, notes, dedupe, search links, CSV/JSON/text
  lib/signature.js Shazam-compatible fingerprint (SongRec port, GPL-3.0-or-later)
  lib/providers.js Shazam (unofficial) and AudD (official, keyed) behind one interface,
                    both with a 10 s request timeout
  lib/pcm-worklet.js 16 kHz PCM tap used by the offscreen capture
  offscreen.html/js  audio boost pipeline (capture -> gain -> limiter -> output) and
                   identification PCM tap
scripts/           icon generator, static checks (npm test), signature regression,
                   browser selection helper (Chrome default, MCP_BROWSER=edge),
                   harness runner, E2E rig, real-site YouTube check, screenshot generator
test/              chrome mock, popup harness, background harness, media fixtures
docs/              RESEARCH.md (why), DESIGN.md (look), PLAN.md (roadmap), CHECKLIST.md (manual pass)
```

**Speed precedence** (single source of truth in `lib/speed.js`, enforced by the
background worker, normative invariants R1–R7 in [docs/DESIGN.md](docs/DESIGN.md)):
a page without an override inherits the global speed; changing the global speed
updates every inheriting page; an overridden page keeps its rate; a page-originated
`ratechange` away from the inherited rate becomes the page's override; a change
landing exactly on the global rate is inheritance; resetting a page re-applies
global — including to paused media — and is atomic against in-flight stale reports
(per-tab policy revisions). Extension-initiated steps move in exact 0.25×
increments from the rate in effect; website rates are preserved exactly.

See [docs/RESEARCH.md](docs/RESEARCH.md) for how Chrome's Global Media Controls works,
how tab capture + offscreen processing is meant to be wired, and why this extension
is built the way it is.

## Known limits

- Media inside closed shadow roots, DRM-protected pages and WebAudio-only playback can't be
  reached by any extension in this category (Chrome's internal media session service is not
  exposed to extensions).
- Song identification captures only the current tab (the `activeTab` grant) or an
  already boosted tab, one capture at a time. Shazam's endpoint is unofficial and
  may break or rate-limit; AudD needs a key and spends quota; provider requests
  time out after 10 s. Tabs Chrome refuses to capture cannot be identified (the
  popup shows `Chrome doesn't allow listening to this page.`).
- YouTube cleanup is page-DOM dependent: the selectors were checked on live
  YouTube (signed out in the automated pass) and may break when YouTube changes
  its markup. Verified signed out: home feed and category chips, search Shorts
  shelves/lockups and mini-sidebar entry, channel Shorts tab, related hidden
  with description/playlist/#chat-container kept, end-screen content/suggestions
  hidden, player next/prev/play controls not hidden by cleanup and playlist
  Next/Previous still changing and returning live video identity, and direct
  and `yt-navigate` `/shorts/ID` → `/watch?v=ID` redirects. Not verified live:
  signed-in sidebar `ytd-guide-entry-renderer` and subscription Shorts items
  (require a signed-in profile); `ytd-rich-shelf-renderer[is-shorts]` (no such
  shelf rendered in the signed-out runs; `ytd-reel-shelf-renderer` was observed
  hidden on a live channel page in a separate signed-out pass); `.ytp-ce-element`
  (not present on the tested video); a mounted `ytd-live-chat-frame` (the
  signed-out live page kept #chat-container visible but did not mount the
  frame); `.ytp-cards-teaser` (present but already `display:none` at rest);
  and legacy fallback selectors (`tp-yt-paper-tab`, `ytd-tab-renderer`,
  `ytd-video-renderer`, `ytd-grid-video-renderer`, `ytd-rich-item-renderer` /
  `yt-lockup-view-model` Shorts variants, and the mini-guide `aria-label`
  variant).
- The away timer depends on Chrome's `idle` state and alarms while the browser
  is running; `chrome.idle` fires after a 60 s detection interval, so the idle
  alarm is scheduled for the remaining duration (duration − 60 s). Alarms are
  approximate and a closed browser clears the countdown on next startup rather
  than pausing retroactively. All timer modes are off by default; Duration is
  hidden while the mode is Off and the helper line describes the selected mode.
- A card pause ignores a lagging `tab.audible` for 3 s (Chrome can keep it true
  briefly after sound stops); after 3 s the row re-reads the tab truth, and a
  probe/ping/command reporting playing ends the hold immediately. Play/pause
  never reorders cards; ordering updates when the popup opens, tabs appear or
  disappear, or the pin changes.
- Identification needs a few seconds of recognizable audio: very short clips,
  speech, silence and heavily processed audio may produce "No match" or
  "Nothing audible".
- Next/previous track only exists on sites with an adapter (YouTube, Spotify, SoundCloud); other
  sites expose no next/prev control an extension could drive.
- Loop is element-level (`media.loop`). The injected guard belongs to the track
  where loop was enabled: on YouTube it compares the URL's `v` parameter, and
  elsewhere the full URL (so URL changes, even same-document ones, turn our
  loop off while the popup is closed). A page-owned loop is never touched.
  Ad suspension/restore relies on YouTube's `.ad-showing` class; if the page
  reuses the element without changing the URL and without that marker, the
  loop follows the element as usual. Live streams are disabled by duration
  (`Infinity`).
- Native player UI synchronization is implemented only for YouTube, through the player's
  internal (undocumented) `#movie_player` methods; it may break if YouTube changes them, and it
  falls back to element-level control when they are absent. Spotify and SoundCloud's web players
  expose no reliable public player API — on those sites the popup readout and element state stay
  truthful while the site's own indicator keeps its own model.
- `chrome://` pages can be listed and muted but not play/paused, speed-managed, or boosted —
  they are not injectable and cannot be captured.
- The speed manager enforces the policy blindly on **playing** media; a paused element takes
  the policy when it is untouched (at 1.00× or extension-set) and keeps a foreign rate until it
  plays (then it is adopted or applied). A reset or a page-speed command reaches paused media
  directly; a plain global change does not clobber a paused element's site-set rate.
- A page-originated rate change is adopted whatever its origin (user menu or site JS) — the
  browser does not expose intent. A short event-driven settling window after attach,
  `loadedmetadata`/`canplay` and `play` treats writes made while a player takes over new
  media as setup and re-applies the page policy; a change made once the media has settled
  is adopted as a native/user choice. A site re-applying a non-default rate last chosen in
  its own menu is indistinguishable from a live user choice and is adopted the same way.
  The card always shows what actually happened (override / website-set / inheriting); the
  reset button is always one click away.
- MediaStream-backed elements (`srcObject` live previews) cannot hold an arbitrary playbackRate —
  Chromium clamps the write — so the manager skips them entirely.
- **Site volume indicators** are owned by the site. The extension writes the media element's
  `volume`; the browser then fires the standard `volumechange` event, which any site (including
  the test fixture) can use to move its own slider. Sites that ignore that event and keep a
  private volume model are synchronized only through a feature-detected adapter: on YouTube the
  extension calls the first-party player's **internal** methods (`#movie_player`, the same
  method names the IFrame API uses). These are **not** the official YouTube IFrame Player API,
  are undocumented and may change; when they are absent the element write still applies and the
  popup readout stays the truthful source. Visual YouTube volume-indicator and
  speed-menu synchronization remains manual (#45b/#45c); `youtube-check` does
  not assert those indicators, and its current run is unexecuted.
- Boost gain is per-tab and multiplicative with element volume and tab mute: muting the tab
  mutes the boosted output too (the pipeline mirrors the browser's tab-mute state, because
  a captured stream does not reliably carry it). High boost levels may distort; a limiter
  tames but does not eliminate it.
- While a tab is captured, the browser shows its recording indicator — that is how
  `tabCapture` works, for every extension in this category. Boost **starts** are limited to
  the viewed tab (the platform's `activeTab` rule); once started, the capture is a tab-level
  setting and continues across navigation until reset or tab close.
- The action-popup's outer frame, shadow and window decorations are owned by the browser
  (square on Chrome); CSS styles only the internal surface. The document paints the theme
  colour edge to edge, so there is no gap, and the cards/popovers keep their rounded internal
  surface. Screenshots capture the popup content, not the browser-owned frame.

## Licence and credits

This repository is licensed under the GNU General Public License v3.0
(GPL-3.0); see [LICENSE](LICENSE).

The Shazam-compatible audio signature in `extension/lib/signature.js` is a
JavaScript port of the Python implementation in
[SongRec](https://github.com/marin-m/SongRec) (GPL-3.0), © its authors. Credit
for the original fingerprinting algorithm and implementation goes to the
SongRec project.

The YouTube cleanup selector starting points come from
[levelsio/superlevels](https://github.com/levelsio/superlevels) `unhook.js`
(MIT). They were checked and extended against live YouTube for this project;
the extension does not copy its blanket `ytd-rich-shelf-renderer` rule.
