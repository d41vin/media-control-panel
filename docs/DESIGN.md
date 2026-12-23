# Design — v2.3 "Quiet media cards"

A compact control surface for a 440 px toolbar popup. The reference is Chrome's
Global Media Controls for *behavior*; the look is quiet and neutral: Linear's
greys, one burgundy accent, short radii and a single type family (bundled
Inter). Cards carry full control surfaces on every row, so the surface stays
calm while the controls stay visible.

---

## Speed state model (normative)

This section is the single, explicit speed policy the implementation enforces.
The behavior reference is the public Global Speed extension (polywock) — its
engineering pattern of *stamping* both `playbackRate` and `defaultPlaybackRate`
is adopted; its "global always wins" model is not (this product respects
native player choices, see R5).

### Owners — one source of truth per piece of state

| State | Owner | Store |
|---|---|---|
| Global speed | background worker | `storage.local` `speed` |
| Page overrides `{[tabId]: {url, rate, at}}` | background worker | `storage.session` `speedOverrides` |
| Policy revision per tab (`rev`) | background worker | `storage.session` `speedRevs` |
| Committed document URL per tab | background worker | `storage.session` `speedCommitted` |
| Committed frame documents | background worker | `storage.session` `speedFrameDocs` |
| Managed tabs (may hold a page manager) | background worker | `storage.session` `speedManaged` |
| Element echo suppression | page manager (in-page) | `echoCredits` + `__mcpRate` markers |
| Player-settling window | page manager (in-page) | `settleUntil` WeakMap |
| Boost state `{[tabId]: {gain, state}}` | background worker | `storage.session` `boosts` |
| Identification run (capture + attempts) | background worker | in memory |
| Identification running state / last result | background worker | `storage.session` `identify` |
| Song history | background worker | `storage.local` `songHistory` |
| AudD token | popup writes / worker reads | `storage.local` `auddKey` |
| Last service status | background worker | `storage.local` `identifyStatus` |
| Settings (incl. appearance, service) | popup writes / worker reads | `storage.local` `settings` |
| Popup display mirror | popup (memory + storage events) | never written by the popup |

### The policy revision (rev)

One monotonic counter **per tab**. An override set (popup command or adopted
native report) or clear (reset or tab removal) advances that tab's revision.
Every replacement top-level committed document also advances it exactly once,
whether or not an override existed; deleting that document's override does not
add a second increment. Same-document history/hash transitions do not increment.
Ordinary global-speed fan-out deliberately does not increment revisions: syncs
re-read live state in their serialized queue, so a native choice made while an
apply is queued can still be adopted (plan 025).

Every manager injection and every `mcp-speed-apply` carries the rev current
when it was dispatched; every `mcp-speed-report` carries the rev the manager
was last given. The manager ignores older installations and applies; the
background drops reports whose rev is not current.

- **R1 (staleness is structural, not timed).** A report is honored iff
  `report.rev === currentRev`. Anything else is speaking about a superseded
  policy and is dropped without side effects. This replaces the former
  1500 ms echo window, which could swallow genuine native choices and fail on
  late echoes. Wall-clock time never decides anything.
- **R1a (frame-aware provenance).** The manager runs in every frame and each
  frame document has its own `documentId`. A report is validated against the
  committed document of the REPORTING frame (`sender.frameId`): a current
  iframe document is accepted, a replaced or navigated-away one is rejected.
  Subframe commits are recorded from `webNavigation.onCommitted` (frameId > 0)
  and an idempotent re-sync installs the manager into the new frame document.
  The page OVERRIDE still belongs to the tab's committed top-level document —
  frame provenance only validates who spoke, never where the policy lives.

### Precedence (unchanged)

1. A page with an override runs at the override rate, exactly (1.10× stays
   1.10×); 2. otherwise it inherits the global speed; 3. extension-initiated
   adjustments snap to the 0.25 grid, observed/native rates never snap; 4.
   changing the global speed updates every inheriting page and never touches
   an overridden page.

### Override scope — committed documents, not URLs seen

`webNavigation.onCommitted` (top frame) records the tab's **committed
document identity** — the event's unique `documentId` (Chrome 106+; this
build's floor is 123) plus the URL; `onHistoryStateUpdated` and
`onReferenceFragmentUpdated` mark same-document transitions.

- **R2.** An override is cleared when the tab's committed *document* changes —
  identity is the `documentId`, not the URL. A hard reload of the same URL
  produces a new document and clears the override; URL comparison is only the
  fallback for entries recorded before a commit was seen. Every replacement
  document invalidates prior reports with exactly one revision increment even
  when it has no override; override deletion joins that same increment. SPA
  `pushState` and hash changes fire no `onCommitted`, so they neither clear the
  override nor increment the revision.
- **R3.** A same-document transition keeps the override and re-syncs
  enforcement, so media the SPA creates next receives the current policy.

### Enforcement (page manager)

Installed (idempotent re-injection) into all frames of **every open,
injectable tab** while enforcement is needed (global ≠ 1.00× or any override)
— candidate detection (audible/muted/recent/pinned) cannot see a silent page
whose media has not played yet, and the global-speed promise covers existing
tabs **and tabs created after the policy was chosen**. Every enforcement
decision awaits the worker's startup state load (`ensureSpeedState`), so an
event racing a fresh worker never evaluates the factory defaults and answers
with a disconnect; `tabs.onCreated`, `tabs.onUpdated` and
`webNavigation.onCommitted` all feed the same idempotent sync. The whole
fan-out only runs while a policy is active; at factory defaults nothing is
injected or polled. Disconnected everywhere when no policy remains.

- **R4 (default-rate stamping).** Writing the policy also writes the element's
  `defaultPlaybackRate` (the site's prior value is remembered). The media load
  algorithm resets `playbackRate` to `defaultPlaybackRate` whenever a source
  changes, so stamped elements survive src swaps and site reloads with no
  event handling at all — the same mechanism Global Speed uses. Teardown
  restores stamped defaults and returns media the extension moved to 1.00×.
- **R4a (playing vs paused media).** Playing media is enforced blindly (its
  foreign rates were already reported through ratechange). Paused or ended
  media keeps a foreign rate under a plain sync — the page may have chosen
  it; adopt-on-play reports it — and takes the policy when the injection is a
  user command (page-speed choice or reset, `adoptForeign: false`), so a
  reset reaches paused media and old override values cannot resurface after
  play/pause.
- **R4b (player initialization is not a page choice).** Attaching a media
  element and its `emptied`/`loadstart`/`loadedmetadata`/`loadeddata`/
  `canplay`/`playing` events open a short (2 s) settling window. Within that
  window a `ratechange` is the site's player initializing itself — YouTube
  writes its own default 1.00× on every new video — so the manager re-stamps
  the policy (both rates) and does not report it. Once the window expires, a
  rate change is a real native/user choice and follows R5. The window is
  event-driven and bounded; there is no polling. This is what keeps a page
  override on the next SPA video and what keeps a newly opened tab at the
  global speed when its player announces 1.00×.
- Encounter rule (injection / `play`): at the expected rate → nothing; at
  1.00× (untouched default) or at a rate this extension set (`__mcpRate`) →
  apply the policy; at any other foreign rate → report it, unless the
  injection came from a per-page popup command (`adoptForeign: false`) — the
  user's fresh choice overwrites pre-existing foreign rates — or the element
  is still settling (R4b), in which case the policy wins.
- `ratechange`: own echo (echo credit + `__mcpRate` match) → consumed, no
  report; page matched the expected rate → nothing; still settling → re-stamp
  without reporting; otherwise → report with rev.

### Report semantics and honest limits

- **R5.** A ratechange report while a policy is enforced is adopted as the
  page override, with two declared limits: a change landing exactly on the
  global rate resumes inheritance (indistinguishable from inheriting), and a
  rate a site re-applies from its own saved settings after the element has
  settled is indistinguishable from a live user choice and is adopted the
  same way. Player initialization writes inside the settling window (R4b) are
  excluded from this: they are setup, not intent. The browser exposes no
  source identifier for media-rate changes; the popup always displays what
  actually happened (override vs website-set vs inheriting) and
  reset-to-global is one click.

### Atomicity

- **R6.** All speed syncs serialize through one queue and re-read live state
  at run time; a queued stale sync can never write an older rate over a newer
  choice. Applies carry the rev and the manager drops older ones, so two
  applies can never land out of order.
- **R7.** An override command bumps its tab rev before effects are dispatched;
  replacement-document invalidation likewise precedes report acceptance. A reset
  or navigation-clear therefore cannot be undone by an in-flight report. Global
  changes instead retain each tab rev and rely on the serialized live-state sync
  queue, deliberately permitting a queued native choice to win (plan 025).

### Reset to global

Removes the override, re-applies the current global speed to current media,
and — via the manager that stays installed while global ≠ 1.00× — governs
every later element. Old override values cannot resurface after popup
reopen, play/pause, or global changes (R1/R6/R7).

### Display rules

Policy active → the card shows the policy rate (override marked with accent +
visible reset). No policy → the card shows the element's *observed* rate,
labeled "Website-set rate" when it differs from global, and extension steps
build from that observed rate. The popup never writes policy stores; it
mirrors and commands.

## Boost lifecycle (normative)

Boost is a **tab** setting, not a document setting.

- **B1.** A boost starts only from the viewed tab's card (the `activeTab`
  grant is what `tabCapture` requires) and is keyed by `tabId` in
  `storage.session` `boosts`. State values: `pending`, `active`, `error`.
- **B2.** Chrome's tab-capture stream continues across navigations in the same
  tab. SPA pushState/hash changes, full reloads, committed navigation and a
  navigation to another origin therefore do **not** stop or restart the
  pipeline. No navigation handler calls the boost stop path.
- **B3.** Only an explicit reset to 100 %, tab close, or the stream ending on
  its own stops the capture. A stop carries the per-tab request id so a
  delayed stop from an older request cannot tear down a newer pipeline.
- **B4.** At most one capture pipeline exists per tab: a start while one is in
  flight is dropped (its requested gain is applied on success), and the
  offscreen document itself refuses a second chain for the same tab.
- **B5.** A browser restart never restores capture: `storage.session` is gone
  and a live offscreen document is required for an `active` entry. A worker
  restart keeps a live pipeline (the document exists) and truthfully clears
  one that vanished.
- **B6.** Element volume, tab mute and boost are independent controls whose
  effects multiply at playback; moving one never changes another.

## Song identification lifecycle (normative)

The worker coordinates, the offscreen document captures, and only a derived
payload leaves the device. One run per tab at a time; capture is the current
tab only (B1's `activeTab` rule), except that an already boosted tab is tapped
from its existing chain stream (no second capture, boost graph untouched).

- **S1 (boost wins).** Starting a boost cancels a running identification for
  that tab and waits until its tracks and contexts are released before the
  boost capture is requested. A cold worker loads boost state before deciding
  whether to tap or capture.
- **S2 (attempts).** The same growing PCM buffer is tried at 4, 8 and 12 s and
  stops at the first match. A zero-peak signature is `Nothing audible` and
  never calls a service. AudD gets one attempt (at 12 s) because it charges per
  request; it is never tried automatically after a Shazam failure.
- **S3 (state).** The in-memory run owns capture; `storage.session` `identify`
  mirrors it per tab so the popup can close and reopen mid-run. A worker
  restart has no runs: startup converges any listening entry to `interrupted`
  and tells the offscreen document to drop surviving taps (no orphan).
- **S4 (history).** `storage.local` `songHistory` keeps at most 1000 entries,
  newest first: `{id, title, artist, album, art, links, service, sourceUrl,
  tabTitle, positionSec, at}`. The same song from the same tab within 10
  minutes updates the existing entry (keeping its id).
- **S5 (keys).** The AudD token lives on its own `storage.local` key
  (`auddKey`), never inside `settings` (whose normalize drops it), and is never
  logged, exported or committed. Shazam receives the fingerprint plus fixed
  placeholder geolocation and `UTC`; AudD receives a short WAV clip.
- **S6 (export).** CSV quotes every field, prefixes `= + - @` values with an
  apostrophe, and has the columns Title, Artist, Album, Identified at, Source
  URL, Link; JSON is the entry array; text is readable lines.

## Truthful tab state (mute)

The popup renders the EFFECTIVE tab mute and never invents a state: the
browser's `tab.mutedInfo`, or the boost pipeline's own mute while a tab is
captured (Chrome can revert a browser tab mute on a captured tab, observed as
the icon flipping back within a fraction of a second). The quick-mute toggle
reads `chrome.tabs.get` before issuing one `chrome.tabs.update({muted})`, then
applies the resolved Tab (the same truth `tabs.onUpdated` carries); for a
boosted tab it also writes the pipeline mute (`mcp-boost-mute`), recorded with
`mutedExplicit` so a browser revert cannot undo the user's choice. Mute all
does the same per row, and a focus / visibility return re-reads the listed
tabs once. There is no extension code path that unmutes a tab except an
explicit Mute all / shortcut action (and the popup's own unmute). A stale
read that began before a mute command is discarded by the row's command
timestamp, and `makeRow` reuses an existing record instead of appending a
duplicate card, so the icon the user clicked is the icon that updates.

## Two audio truths and player-API sync (normative)

The extension distinguishes two independent mute states and never merges
them. The volume popover names both, side by side, each row its own toggle:

| State | Owner | Written through | Popup surface |
|---|---|---|---|
| Browser tab mute | Chrome (`tab.mutedInfo`) | `chrome.tabs.update({muted})` | card speaker icon, popover "Tab audio" row, Mute all, Alt+Shift+M (effective together with the boost mute below) |
| Boost mute | the offscreen capture chain (`boosts[tabId].muted`) | `mcp-boost-mute` → offscreen gain | card speaker icon, popover "Tab audio" row, Mute all (only while the tab is boosted) |
| Native player mute | the SITE PLAYER's own model when it exposes one (`#movie_player.isMuted/mute/unMute`), else the element (`muted`) | `setMuted` (MAIN world, player API) / `pageSetMuted` (element fallback) | popover "Player audio" row |
| Normal volume | the media element (`volume`) | element write (`pageSetVolume`) | popover slider + readout |
| Tab boost | the capture pipeline | offscreen gain node | boost chip + popover |

- **M1 (independence).** Tab mute and player mute are written through
  different channels and can disagree; no code path lets one reverse the
  other. A native player mute never touches `tabs.update`, and tab mute
  never writes an element.
- **M4 (boost-owned mute).** A captured tab's audio flows through the
  offscreen gain, and Chrome may revert the browser tab mute on it. Each boost
  entry carries `muted` (effective), `mutedExplicit` (a popup choice owns it)
  and a monotonic `muteSeq` that invalidates in-flight browser-event syncs.
  Browser mute is one-way into the chain: it may silence a boost, but a
  browser unmute never clears the pipeline mute (unmuting is the popup's job).
  The offscreen gain is 0 while muted and the user's gain is restored on
  unmute; the popup renders `tab.mutedInfo || boost.muted` as one effective
  Tab-audio state.
- **M2 (site → extension).** A native player change (the site's own mute
  button, volume slider or rate menu) reaches the popup through observation:
  the ping loop of an open card carries the primary element's `muted` and
  `volume`, and the volume popover keeps that loop alive even for PAUSED
  media while it is open. On a player with an internal state model (YouTube),
  the same ping also asks the adapter for the player's own `isMuted()` and
  uses that for the "Player audio" row — a player whose UI updates the element
  lazily still shows its true state. Opening the popover fires one fresh ping,
  so the slider shows the element's current truth — never the snapshot from
  when the popup or probe was new, and never a jump-back from an older probe.
- **M3 (extension → site, generic).** Extension writes land on the element;
  the standard `volumechange`/`ratechange` events carry them to any site
  that listens (`test/volume-sync.html` proves it with no adapter). The
  popup readout always reflects what actually landed: a site that rounds or
  clamps is corrected by the confirmation ping.
- **Y1 (private players).** A player that keeps its own UI state — YouTube's
  first-party player is the reported case — ignores element writes in its
  UI, and some builds actively REASSERT their internal mute model over
  element writes (sometimes only on tab activation). It is synchronized
  through the player's INTERNAL methods (`#movie_player`, the same method
  names the IFrame Player API uses — NOT the official API, undocumented,
  and changeable) by adapter capabilities that run in the MAIN world (those
  objects live in the page world), host-gated to known hosts and
  feature-detected; every failure path falls back to the element:
  - `syncPlayer` — the direction is per channel, because ownership is per
    channel. **Rate/volume: ELEMENT → API** (the manager/slider write the
    element; the site UI follows its own model). **Mute: PLAYER → ELEMENT**
    (the player's model is the site's own truth; the element is aligned to
    it, never the other way — element-first mute writes lose on reasserting
    builds, the reported failure). A clamping rate menu may not drag the
    media down: the element's actual rate is restored, and a per-element
    marker prevents re-fighting the same reconciliation. The sync stamps the
    element (`data-mcp-player-sync`, a content attribute visible from both
    worlds) before pushing the rate: ratechanges arriving within a short
    window of that stamp are the sync's own clamp/restore echoes across
    worlds and are re-stamped without reporting (verified against a
    dragging-build fixture in the e2e clamp-loop step).
  - `setMuted` — the player API is the only mute channel that sticks on a
    reasserting player: `p.mute()/p.unMute()`, then the ACTUAL `isMuted()`
    is read back and adopted by the popup (commands are idempotent and
    reconciled, never optimistic-only).
  - `readState` — the popup's ping reads the player's own `isMuted()` so the
    "Player audio" row follows native site mute even on builds whose UI
    updates the element lazily; `null` (no player surface) falls back to the
    element. The syncPlayer mute branch re-asserts the player's model
    through its own API (`p.mute()/p.unMute()`); on builds that re-push
    their model onto the element this aligns it (the path the real-site script
    asserts when executed; its current run remains unexecuted); on builds that
    ignore the call the alignment is best-effort and the documented Y1
    element fallback applies.
- **Y2 (when syncs fire).** After every speed apply on an adapter-host tab
  (background), and after every popup-initiated volume/player-mute command
  there, exactly one `syncPlayer` runs. A settled player sees zero writes —
  idempotence is asserted in the E2E rig (reassertion, reverted element
  writes and both sync directions are covered there too). Sites without a
  reliable public player API (Spotify, SoundCloud web players) declare no
  sync capability: element truth stays the display source, player mute is
  the element's `muted`, and next/prev remains their only adapter surface.

## Appearance

One `theme` preference (`system` | `light` | `dark`, default `system`) lives
in `storage.local` `settings`. The popup sets `data-theme` on `<html>`:
`system` leaves `color-scheme: light dark` (and its `light-dark()` tokens) in
charge, while `light`/`dark` pin `color-scheme` on the root. Every card,
popover, switch, range control and disabled state reads the same tokens, so
one attribute repaints the whole surface. The document's own background is the theme paper, painted
edge to edge so no gap shows around the browser-owned popup frame; the
cards/popovers are the rounded inner surfaces. The frame's own shape and
shadow belong to the browser and are not styled by the extension.

## Computational rules for controls

- Normal volume: 0–100 % with `step=0.05` (5 %). Pointer drag and keyboard
  arrows snap to the same grid; the readout is the actual value.
- Tab boost: 100–600 % with `step=10` (10 %); the readout is the actual gain.
- Mouse wheel: anywhere over an OPEN volume or boost popover, one wheel notch
  moves that slider one step (5 % / 10 %) in the wheel's direction, through the
  same input path as dragging; the popup itself does not scroll. Ctrl/Cmd+wheel
  is left to the browser (zoom).
- Site-set element volumes are displayed truthfully even when they are not on
  the 5 % grid; the next pointer/keyboard interaction snaps to it.
- Site volume indicators: the extension writes the element's `volume` and the
  browser emits the standard `volumechange`; a site that listens (the test
  fixture does) follows with no adapter. A site with a private volume model
  that ignores the event keeps its own display — documented, not hacked
  around.

---

## Principles

1. **Type leads.** Words carry actions; a recognizable brand mark may sit
   beside a label, never replace it. No decoration that doesn't inform. One
   display moment per state (the bar mark when empty).
2. **The grid is non-negotiable.** 8 px baseline, 12–14 px gutters, 8 px card
   gap. Everything aligns to it.
3. **Neutral + one accent.** Burgundy means *live or chosen by the user*:
   playing, switched on, muted, boosted, overridden, pinned, focused, slider
   hover. Coral means destructive or failed (Close tab, boost errors).
   Everything else is grey. Never decoration. One glyph per meaning: mute is
   the speaker / struck speaker, volume is faders, boost is the bolt, and
   ±10 s are circular arrows carrying the 10 — never confusable with
   prev/next track.
4. **Flat, softly.** Zero shadows, zero gradients, 1 px hairlines. Radii:
   4 badges, 6 controls, 8 artwork and play, 12 cards, pill switches. The
   popup document fills the browser-owned bubble edge to edge in the theme
   paper (the outer frame and its corners are Chromium's, not ours). Depth
   comes from hierarchy, not elevation.
5. **Fast is a feature.** Inter Variable is bundled with the extension (OFL,
   local file, never a CDN); the system UI stack is the fallback. Native
   `title` tooltips — no tooltip JS. CSS transitions 150 ms or less, all
   disabled under `prefers-reduced-motion`.
6. **Controls are visible, states are truthful.** Everything the card can do
   sits on the card — no details accordion. A control that cannot act is
   disabled; a state that is not real (boost "active" without a pipeline) is
   never shown.

## Tokens

```css
--paper:        light-dark(#f7f8f8, #08090a)   /* stage */
--card:         light-dark(#ffffff, #0f1011)   /* card surface */
--raised:       light-dark(#eeeff1, #1c1d20)   /* selected segment, kbd */
--ink:          light-dark(#0f1011, #e5e5e6)
--muted:        light-dark(#62666d, #8a8f98)
--faint:        light-dark(#8a8f98, #62666d)   /* disabled, off switch */
--hairline:     light-dark(#e5e5e6, #23252a)
--track:        light-dark(#d9dbde, #383b3f)   /* slider rails, scrollbar */
--hover:        light-dark(rgb(8 9 10 / 5%), rgb(255 255 255 / 6%))
--accent:       light-dark(#8a1f41, #96294a)   /* burgundy */
--accent-hover: light-dark(#751a37, #ab3056)
--accent-text:  light-dark(#8a1f41, #e8708c)   /* accent on text-sized marks */
--accent-soft:  light-dark(rgb(138 31 65 / 8%), rgb(232 112 140 / 13%))
--danger:       light-dark(#c23b3b, #eb5757)   /* coral */
--on-accent:    #ffffff
--art-badge:    light-dark(rgb(255 255 255 / 90%), rgb(8 9 10 / 88%))
```

Colour follows one rule: burgundy is *live or chosen by the user*, coral is
*destructive or failed*, everything else is grey. `light-dark()` plus
`color-scheme` carries both themes; `data-theme` on `<html>` overrides System.

Type scale (Inter Variable, 100–900; system UI is the fallback):

| Role | Size/weight | Notes |
|---|---|---|
| Wordmark | 13 px / 590, −0.01 em | sentence case; 16 px mark |
| Section labels | 12 px / 510 | `Speed`, `Volume`, `Tab boost` — sentence case |
| Card title | 13 px / 590 (510 paused) | tab or media title, one line, ellipsis |
| Card site | 11 px / 400 | hostname, `· ×N` multi-element count |
| Times, readouts | 11–12 px / 510 | `font-variant-numeric: tabular-nums` |
| Empty label | 14 px / 590 | `Nothing playing`; hint 12 px muted |
| LIVE tag | 11 px / 590, +0.06 em, uppercase | the one tracked all-caps |

Spacing: 2 / 4 / 6 / 8 / 10 / 12; gutter 12 px. Popup: 440 px wide, max-height
600 px (Chrome's action-popup limit).

## shadcn/ui → vanilla mapping

Each shadcn concept is hand-rolled at near-zero cost — no framework, no copy
dirs, just the pattern:

| shadcn | Our take |
|---|---|
| Card | `.card` — 1 px hairline, 12 px radius, burgundy border when pinned |
| Button (ghost / icon) | `.icon-btn` 28×28, 6 px radius (play 40×40, 8 px radius, burgundy fill) |
| Button (text) | header text buttons: 26 px tall, 12 px/510, hairline border, sentence case |
| Stepper | one 26 px hairline `.stepper` group around the readout; reset is a separate 24 px button outside it |
| Badge / chip | `.boost-btn` chip (bolt + percentage) — quiet at 100 %, burgundy soft while active |
| Popover | inline collapsible section (`.popover`, height transition) — volume, boost, overflow menu |
| Separator | 1 px `--hairline` rules — settings rows, popover tops |
| Slider | native `<input type=range>` restyled: 4 px rounded track, 12 px ink thumb, filled portion ink, burgundy on hover/focus |
| Progress | the seek bar's filled portion (same slider, read-only styling) |
| Tooltip | native `title` attributes only |
| Kbd | shortcut hints in settings, 10 px in 1 px hairline box |
| Empty | 48 px outlined bar mark + `Nothing playing` + one-line hint |
| Scroll Area | native `overflow-y: auto`, `scrollbar-width: thin` — one mechanism, no dead `::-webkit-scrollbar` rules |
| Switch | pill `input[type=checkbox]` 32×18, burgundy when on |
| Segmented | `.segmented` 2 px inset group; the selected segment is `--raised` with an inset track ring |

## Anatomy

```
┌────────────────────────────────────────────────┐
│ ▮▮ Media Control                            ♪ ⚙ │  44 px header (mark + name, tools)
│ Speed ·2  [−] 1.00× [+] ↺   Pause all  Mute all │  28 px command row
├────────────────────────────────────────────────┤
│ ┌────────────────────────────────────────────┐ │
│ │ [art]  Video Title …                 [ ❚❚ ]│ │  card head
│ │        youtube.com · ×6                    │ │
│ │ ⏮ ↺10 ────●────────────── ↻10 ⏭            │ │  timeline row
│ │              0:12 / 3:45                    │ │  (time under the track)
│ │ [− 1.00× +] ↺   🔈  ☷  ⚡ 180%  ▣  ⋯        │ │  controls row
│ │    └ popover: Volume ────●──  80 %          │ │  inline, on demand
│ └────────────────────────────────────────────┘ │
│ ┌────────────────────────────────────────────┐ │
│ │ [art]  Song Title …                  [ ▶ ]  │ │
│ └────────────────────────────────────────────┘ │
└────────────────────────────────────────────────┘
```

The two header rows are borderless: the brand line (mark + name left, settings
right) and the command row (speed left, actions right) read as one calm block
above the list. The outer frame above is square because the browser owns it:
Chromium draws the action bubble's frame, shadow and decorations. The document
paints the theme colour edge to edge; the rounded surfaces are the cards and
popovers inside.

- **Art** (40 px, 8 px radius): mediaSession artwork when the page provides
  it, favicon otherwise (contained with 10 px padding, never stretched),
  letter tile (first character of the host) as the last resort. The
  equalizer badge (3 CSS bars, 4 px radius) sits on the art's corner while
  playing; a struck speaker marks a muted tab.
- **Play control**: burgundy fill with a white glyph while playing; neutral
  raised surface while paused, burgundy on hover. Alt+click solos the tab.
- **Timeline row** (Chromium-transport arrangement): prev → back-10 →
  scrubber → forward-10 → next, with the time readout (`0:12 / 3:45`) on its
  own line under the scrubber. The transport buttons and the scrubber share
  one line; the times never push the scrubber off it. Prev/next and ±10 s keep
  their place on every card; unsupported ones disable (adapter missing, site
  button gone or disabled, live streams can't seek) rather than vanish or
  no-op. Live streams replace the slider + times with the burgundy `LIVE` tag
  (the one tracked all-caps) and the row gets `.live`.
- **Controls row**: two groups. The per-page speed stepper is one bordered
  group (`− 1.00× +`) with the `↺` reset outside it, shown only while
  overridden — the group then takes the burgundy border and soft background
  and the value turns burgundy. It sits at the left edge; the media controls
  read **Mute → Volume → Boost → PiP → More** and hug the right edge: the tab
  mute toggle (speaker/struck speaker, burgundy soft while muted), the volume
  button (faders, opens the popover), the boost chip (bolt + percentage,
  burgundy soft while active or open), PiP (only when the primary element is
  video), and the overflow menu (pin target, switch to tab, close tab — each
  with its glyph; close is coral).
- **Popovers** are inline collapsible sections inside the card, not floating
  layers: they cannot clip, overlap, or escape the popup. They animate height
  with `interpolate-size: allow-keywords` and no fixed `max-height`, so any
  content fits. One open at a time across all cards; click-away and `Esc`
  close. An opener's expanded state outranks the hover rule, so it never
  wipes while the pointer is on it.
- **Command row** under the brand line: speed label with the override count
  (`Speed · 2`, tooltip spells it out), one grouped stepper with reset
  outside it on the left; Pause all / Mute all as bordered text buttons on
  the right. Disabled states at 0.25× / 16.00× / 1.00× (reset is pointless
  at the default). Speeds above a site player's own menu cap still play —
  YouTube's menu stops at 2.00× while the media runs at up to 16×; the card
  always shows the element's actual rate.
- **Settings view**: the gear replaces the list with a full-height scrolling
  view (same back button as Songs): **General** holds the appearance segmented
  control and three toggle rows (label + one-line description + pill switch);
  **Song identification** holds the service choice, the masked AudD key with
  Save/Remove and a link to its dashboard, the last status with Test, and the
  shortcut. `Esc` and back return to the list; the gear turns burgundy while
  the view is open.
- **Songs view**: the note button next to the gear replaces the list with the
  identification and history surface (back button + title). Listening is an
  accent-bordered card: `tab title · site`, a centered animated waveform
  (static under reduced motion), then `Listening… N of 12 s` and Cancel. A
  match is a burgundy-bordered card with artwork, title, artist, album and
  Copy (primary) / brand-marked YouTube / Spotify / Apple Music. Errors are
  distinct cards: `No match` and
  `Nothing audible` (both Retry), `Service not responding` (Details, and
  `Try with AudD` only when a key exists), and capture refusal with Chrome's
  own message. Below: a `History` header with the always-visible search field
  (magnifier + `Search`) and the Export menu (CSV / JSON / copy as text);
  newest-first rows (artwork, title, artist, `time · site`, ⋯) expand on a
  click anywhere on the row, and the expanded panel is one wrapping row of
  actions (Copy, YouTube, Spotify, Apple Music, Shazam when known, Source,
  Delete). `Clear all` keeps its inline confirm. Empty: `No songs yet`.
- **Icons**: one glyph per meaning on a 24×24 grid at 1.75 stroke; transport
  glyphs are solid. mute = speaker / struck speaker · volume = faders ·
  boost = bolt · ±10 s = circular arrows carrying the 10. There is no second
  speaker glyph.
- The pinned card shows the burgundy border; there is no footer.

## States

- **Empty**: the 48 px outlined bar mark, `Nothing playing`, one-line hint.
  Nothing else.
- **Recently playing**: tabs that played this session stay listed while
  paused, so media remains resumable after the popup reopens.
- **Probe-miss** (audible tab where no element was reachable, e.g. a
  `chrome://` player): card still renders with tab-level mute and play;
  seek/volume/speed/boost/PiP are disabled. Never a lying button.
- **Speed override**: burgundy value, burgundy-bordered soft stepper and a
  visible reset; tooltip names both rates (`Page override 1.50× — global is
  2.00×`).
- **Website-set rate** (no policy in force): the card shows the element's
  observed rate, tooltip `Website-set rate 1.50× — global is 1.00×`; stepping
  builds from the observed value.
- **Unknown duration** (metadata not loaded): the seek bar stays visible but
  truthfully disabled with a `—` readout — the burgundy LIVE tag is reserved
  for live streams (`duration === Infinity`), never for media whose metadata
  has not arrived; the timeline flips to normal the moment a probe carries a
  finite duration.
- **Boost**: chip quiet at 100 %, burgundy + percentage while active, `…`
  while starting, honest error text in coral inside the popover if capture
  failed (and a timestamped auto-clear so a failure never sticks).
- **Identification**: listening shows the tab title, animated bars (static
  under reduced motion), `Listening… N of 12 s` and Cancel; a match is the
  burgundy-bordered card; the failures stay distinct — `No match` and
  `Nothing audible` (Retry), `Service not responding` (Details, and
  `Try with AudD` only when a key exists), capture refusal with Chrome's own
  message, and `interrupted` after a worker restart.
- **Dark**: `light-dark()` tokens driven by `color-scheme`; the `data-theme`
  attribute overrides System. No second stylesheet.
- **Focus**: every control has a `:focus-visible` ring in `--accent-text`;
  segments and popover rows use an inset offset so the ring is never clipped.
  `Tab` order runs header → speed bar → card controls in DOM order.
- **Sorting**: pinned target first, then playing, then paused/muted.

## Motion

150 ms `ease-out` on the settings/popover height and opacity, card
border-color, switch track and knob. Height animates through
`interpolate-size: allow-keywords` (Chrome 129+; older versions snap open,
which is acceptable). Equalizer bars: 900 ms loop, three bars, subtle. All
disabled under `prefers-reduced-motion`.

## Keyboard

`↑`/`↓` walk cards (focus lands on the card's play button; `Tab` reaches the
card's other controls natively), `Home`/`End` jump, and `←`/`→` seek ±10 s on
the focused card. While a slider has focus, all four arrows belong to the
slider — native adjustment, no card navigation, no ±10 s seek. `Esc` closes
any open popover first, then returns from Songs or Settings to the media list.
