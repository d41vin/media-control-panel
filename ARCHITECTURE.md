# Architecture

Media Control Panel is a dependency-free MV3 extension: plain HTML/CSS/JS, one bundled font, no build step.
See README for usage and screenshots.

## File map

- `extension/manifest.json` — MV3 manifest: permissions, YouTube content script at `document_start`, four keyboard commands.
- `extension/popup.{html,css,js}` — popup UI: media cards, Songs (identification + history/notes), Settings, away countdown/notice.
- `extension/background.js` — service worker: badge, commands, speed policy authority, boost routing, identification coordination, away timer.
- `extension/content-youtube.js`, `youtube-cleanup.css` — YouTube cleanup switches (html attributes + static CSS + `/shorts/ID` redirect).
- `extension/offscreen.{html,js}` — offscreen audio graph for boost and the identification PCM tap.
- `extension/lib/page.js` — injected page functions (probe/ping/toggle/pause/seek/volume/mute/loop/PiP); self-contained, serialized via `toString`.
- `extension/lib/` — `manager.js` event-driven self-removing speed manager; `loop.js` self-removing per-track loop guard; `speed.js` rate helpers;
  `settings.js` defaults/normalization; `adapters.js` site next/prev + YouTube player sync; `identify.js` history/notes/exports;
  `providers.js` provider registry and AudD requests; `extra-providers.js` optional provider entries (empty by default);
  `pcm-worklet.js` 16 kHz capture tap.
- `scripts/` — `check.mjs` (also runs any `extra-*-test.mjs` tests), `serve-check.mjs`, `harness.mjs`, `e2e.mjs`, `youtube-check.mjs`,
  `screenshot.mjs`, `verify-capture.mjs`, `browser.mjs`, `make-icons.mjs`.
- `test/` — Chrome mock, popup/background harness pages, restart pages, media fixtures, speed-suite/primary-switch/volume-sync/player-sync pages.
- `serve.mjs` — loopback-only fixture server (test/ and extension/ only).
- `README.md`, `ARCHITECTURE.md`, `screenshots/` (four README images; the generated `screenshots/gallery/` is gitignored).

## Speed policy (background + `lib/manager.js`)

- Owners: global speed = `storage.local` `speed`; overrides, per-tab rev, committed top-level/frame docs and managed tabs =
  `storage.session` `speedOverrides`, `speedRevs`, `speedCommitted`, `speedFrameDocs`, `speedManaged`.
  Popup mirrors/commands, never writes policy stores.
- Precedence: override runs exactly (1.10× stays 1.10×); else inherit global. Extension steps move 0.25× from the effective rate;
  native/observed rates never snap. Global changes update inheriting pages, never overridden ones.
- R1/R1a: honor a report iff `report.rev === currentRev`; validate against the reporting frame's committed document
  (`sender.frameId`/documentId). The override stays scoped to the tab's top-level committed document. Staleness is structural, never timed.
- R2/R3: clear an override when the committed top-level `documentId` changes (hard reload included), with exactly one rev bump per
  replacement document even without an override. Same-document pushState/hash keeps the override and re-syncs; tab removal clears it.
- R4: stamp both `playbackRate` and `defaultPlaybackRate` (prior default remembered; teardown restores it and extension-moved media
  to 1.00×), so source swaps keep the policy.
- R4a/R4b: enforce playing media. Paused/ended media keeps a foreign rate under plain sync, but user commands (`adoptForeign: false`,
  page speed or reset) overwrite it. Attach and load/play lifecycle events open a 2 s settling window where rate writes are player
  setup (YouTube's 1.00×) and are re-stamped without reporting.
- R5/R6/R7: after settling, a page ratechange becomes the override (exactly global resumes inheritance); settle-window init writes
  are excluded. One serialized sync queue re-reads live state; applies/reports carry rev and stale ones drop. Override commands and
  document invalidation bump rev before effects; global fan-out keeps rev so queued native choices can win. Managers install in every
  open injectable frame (and new tabs/frames) only while a policy is active, and disconnect everywhere when none remains.
  Echo suppression uses credits/`__mcpRate`; clamp/restore echoes within the `data-mcp-player-sync` window are re-stamped without reporting.

## Boost, mute and audio truths

- B1: boost is a tab setting keyed by `tabId` in `storage.session` `boosts` `{gain, state: pending|active|error}`; starts only on
  the viewed tab (`activeTab` grant for `tabCapture`). Gain is 100–600 % in 10 % steps.
- B2/B3: capture is tab-level; SPA/hash, reloads and cross-origin navigation never stop/restart it. Only reset to 100 %, tab close,
  or stream end stops it; stops carry the per-tab request id so old stops cannot tear down newer pipelines.
- B4/B5/B6: at most one pipeline per tab (offscreen rejects a second chain). Browser restart never restores capture (session state +
  live document required); worker restart keeps a live pipeline and clears a vanished one. Element volume, tab mute and boost
  multiply independently.
- Effective tab mute is `tab.mutedInfo.muted || boost.muted`. M1: tab mute (`chrome.tabs.update({muted})`), player mute and volume are
  separate channels; none can reverse another. M4: boost tracks `muted`, `mutedExplicit`, monotonic `muteSeq`; browser mute is
  one-way into the chain (unmute never clears a pipeline mute); gain is 0 while muted and restored on unmute; popup mute writes
  `mcp-boost-mute`.
- M2/M3: native site changes reach the popup via ping observation (primary element muted/volume/rate; volume popover pings paused
  media and fires a fresh ping on open). Extension writes land on the element and rely on standard `volumechange`/`ratechange`; the
  confirmation ping shows what actually landed, never a stale snapshot or optimistic-only value.

## Player-API sync (YouTube, `lib/adapters.js`)

- Y1: players with private UI/model (YouTube) sync in the MAIN world through host-gated, feature-detected internal `#movie_player`
  methods (not the official IFrame API), falling back to the element. Direction is per channel: rate/volume ELEMENT → API; mute
  PLAYER → ELEMENT (player model authoritative; element aligned). A clamping rate menu cannot drag media down (element rate
  restored; per-element marker stops re-fighting); `setMuted` calls mute/unMute and reads back `isMuted()`; `readState` feeds popup
  Player-audio truth.
- Y2: after every speed apply on an adapter host, and every popup-initiated volume/player-mute command there, exactly one idempotent
  `syncPlayer` runs (settled player sees zero writes). Spotify/SoundCloud declare no player sync: element truth stays the display source.
