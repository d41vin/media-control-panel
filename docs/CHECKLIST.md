# Manual verification checklist

How to test every feature by hand and what to expect. Automated scripts cover
only their stated assertions; this human pass checks real Chrome, real sites,
browser-owned UI and **actual audibility**. Through v2.5 the static checks,
mock harness and E2E cover the new pause hold/rollback, card sizing, loop
button + injected guard, song notes, away-settings helper/duration and the
deterministic broken-art harness fix; v2.5.1 adds current-tab/current-window
card ordering and the `This tab · ` marker (static checks and mock harness
cover both); verification results for the current release are recorded in
README's verification table. A headed real-YouTube
v2.5 pass (Chrome 159.0.8154.113, signed out) observed instant pause staying
paused 350 ms later while `tab.audible` was still true, a full 19 s replay loop,
playlist Next clearing our loop with the popup closed, and the Loop button
disabled during a served ad. The remaining manual checks below (including
**actual audibility**, real-YouTube mid-roll loop suspend/restore, signed-in
YouTube sidebar/Subscriptions, headed E2E/capture and Edge) remain manual.
Chrome is the primary target; Edge is optional (`MCP_BROWSER=edge`) and
currently unverified.

**Setup:** `chrome://extensions` → Developer mode → **Load unpacked** → select
`extension/`. After every code update click **Reload** on the extension card
and reopen the popup (stale assets are the #1 "it's broken" cause).

## Cards and playback

| # | Feature | How to test | Expected |
|---|---|---|---|
| 0 | Install | Load unpacked; click the **puzzle piece** in the toolbar | "Media Control" listed → **pin it**; icon visible on dark *and* light toolbars |
| 1 | Detection | Open YouTube, play any video; click the toolbar icon | One card: artwork/favicon, video title, `YOUTUBE.COM`, equalizer badge + pause icon |
| 2 | Card anatomy | Look at a card | 44 px art + title + source on top, 44 px play button (20 px glyph), seek bar with times, controls row below — **no details chevron anywhere** |
| 2b | Card sizing | Compare card art/play with match card and history | Card art and play are 44 px (play radius 8 px, glyph 20 px); favicon stays a centred 20 px image; title/site stay vertically centred; match art stays 56 px and history art 32 px |
| 3 | Artwork | Open a site that sets mediaSession artwork (e.g. YouTube) | Card art shows the media artwork; sites without it fall back to favicon, then letter tile |
| 4 | Playing state | Pause the video in the tab; reopen the popup | Card shows play icon, no equalizer, lighter title; sorts by pinned → current tab → playing → rest when the popup reopens |
| 5 | Card play/pause | Click the card's play/pause button | The tab's video starts/stops; icon, equalizer, `.paused` and `Pause all` state flip on click with no spinner; the card does not jump |
| 5b | Instant pause with lagging audible | Play a YouTube video, click pause, and watch the card in the same second | Icon flips to Play, equalizer hides, `.paused` applies and Pause all disables immediately despite Chrome's lagging `tab.audible`; after 3 s the row re-reads truth once. A later external resume flips it back at once; a failed command rolls back |
| 5c | Stable card order | With two playing cards (and tabs in another window), play/pause and Alt+solo them | Cards stay where they are; order is pinned, current tab, playing, the rest, then current window and tab position — recomputed only when the popup opens, active tab changes, tabs appear/disappear, or pin changes |
| 5d | Current-tab marker | Open the popup on a media tab; also switch tabs while the popup is open as a page | That card's site line begins with the burgundy `This tab · ` marker; only the active tab is marked, and switching the active tab moves the marker and updates the order |
| 6 | Exclusive playback | Two tabs playing → `Alt+click` play on one card | The clicked tab plays, the other pauses; nothing changes if the clicked card has no playable media |
| 7 | Seek / duration boundaries | Drag the position slider on finite loaded media; then test media whose duration is still unknown and a LIVE stream, including focused-card arrow keys | Loaded finite media jumps and matches the page player. Unknown duration shows `—` with seek, ±10 s and keyboard seeking truthfully disabled until finite metadata arrives (never falsely labelled LIVE). Actual LIVE (`duration === Infinity`) shows the red LIVE tag and disables the same seek controls |
| 8 | ±10 s | Click `−10S` / `+10S` | Page skips 10 s back/forward |
| 9 | Volume popover | Click the speaker icon, drag the slider | Element volume follows in 5 % steps; popover readout matches the value; closing and reopening shows the real value (a fresh read, no stale snapshot); a site that listens to `volumechange` (fixture `test/volume-sync.html`) moves its own indicator |
| 9b | Two audio truths | Open the volume popover and look at the two state rows | `TAB AUDIO` shows the browser tab mute, `PLAYER AUDIO` shows the page player's own mute — they can disagree; each row toggles only its own state (the player row writes the element, never the tab) |
| 9c | Native player mute recognized | Mute the player on the site itself (its own button) | The popover's `PLAYER AUDIO` row flips to `Muted` (accent) within a second while the card is open; `TAB AUDIO` stays `Unmuted` |
| 9d | Player mute survives the site | On YouTube, click `PLAYER AUDIO` once to mute, then switch away and back to the tab; wait a few seconds | It stays muted (the player's own API is the mute channel — the site cannot reassert it back to unmuted). Unmute from the popover restores sound even after the site muted itself first |
| 9e | Real-site automated scope | `npm run youtube-check` (needs internet) | When actually run, its output asserts extension/native player mute and popup state on active/background/activation paths, tab mute independence, element rates at 2× / 2.5× / 4× / 8× / 16× and the popup rate readout. Playlist checks may explicitly SKIP setup. It does not assert the visual speed menu or volume indicator; verify #45b/#45c by hand. Current run: unexecuted |
| 9f | Wheel control | Open the volume popover, scroll anywhere over the popover; repeat in the boost popover | Volume moves in 5 % steps and boost in 10 % steps, each notch one step, and the popup itself does not scroll. The slider, its readout and the page agree |
| 10 | LIVE | Open a live stream | Seek slider replaced by red `LIVE` tag; ±10 s disabled |
| 11 | Multi-element | Fixture page (`npm run serve` → `localhost:8080/test/media-page.html`) | Site line shows `· ×N`; controls target the playing element |
| 12 | Switch tab | Click a card title (or the menu's `Switch to tab`) | Jumps to that tab and focuses its window |
| 13 | Close tab | Menu → `Close tab` | Tab closes; card disappears; badge updates |
| 14 | PiP | Click `PIP` on a video card | Floating video window; button accent while active; click again to return. No PiP button on audio-only cards |
| 15 | Track adapters | Manually open a playable YouTube / Spotify / SoundCloud queue; click Next, then Previous | Each click must change the actual track identity and then return it—not merely click. Card title, artwork and position/duration must refresh to the new track; Previous/Next availability must follow the site's exposed state. On YouTube's first playlist video, hidden/aria-disabled/disabled Previous makes the popup's Previous disabled. Spotify/SoundCloud live behavior is **manual/unverified**; mock mappings are not live proof |
| 15b | Loop button | Look at the controls row on a finite video/audio card | 28 px loop icon button directly after the speed group and before mute, `aria-label="Loop"`, `aria-pressed`, burgundy `.on` when active; row does not wrap when reset + boost + PiP are all showing; disabled on live streams and when there is no element |
| 15c | Loop replay | Turn Loop on for a normal video (e.g. YouTube) and let it reach the end | The same video replays from the start; turning Loop off stops looping at the next end |
| 15d | Loop track ownership | With Loop on, switch to another video or playlist track; also turn on YouTube's own right-click Loop without our button | Our loop turns off on the new track even with the popup closed; a loop set by the page itself shows on our button and is never automatically turned off |
| 15e | Loop and ads | With Loop on, let a pre-roll or mid-roll ad appear | The ad plays once (not looped); our loop is suspended during `.ad-showing` and restored when the video returns; the Loop button is disabled while the ad shows |
| 15f | Loop URL scope | On a non-YouTube SPA/media page, turn Loop on and change the URL/track; also set `video.loop = true` directly in the page console | Our loop (if enabled by the button) turns off on the URL change; a page-set loop stays untouched |
| 16 | Tab mute | Click the speaker icon in the card's controls row | Tab silenced **without pausing**; struck-speaker badge appears; hold for 3+ s - it stays muted, the icon stays struck (accent), and the tab strip agrees. Unmute restores . The popover's `TAB AUDIO` row shows and toggles the same state |
| 16b | Boosted tab mute | Boost a tab, then click its card speaker (and the popover's `TAB AUDIO` row) | The boosted audio goes silent and the icon stays muted (no quick flip back, even if Chrome reverts the browser tab mute). Unmute restores the boost at the same gain. A second, unboosted tab mutes through the browser as usual |
| 17 | Mute all / Unmute all | Two tabs playing, one boosted → `MUTE ALL` | Both tabs silenced (the boosted one through its capture chain); the label flips to `UNMUTE ALL` right away; click restores. The players' own mute state is untouched |
| 18 | Pause all / Resume | Two tabs playing → `PAUSE ALL`, then pause a third tab by hand, then click `RESUME` | Every playing tab pauses (embeds included) and the button becomes `RESUME`; Resume plays back only the tabs Pause all paused — the hand-paused third tab stays paused — and the button returns to `PAUSE ALL` |
| 19 | Badge | Play media in two tabs | Badge shows `2`; pause both → badge disappears |
| 20 | Pin target | Menu → `Pin as target` | Card border turns accent; footer `TARGET · site`; menu reads `Unpin target` |
| 21 | Keyboard: target | With a pin, press `Alt+Shift+Space` anywhere | Pinned tab's media toggles without the popup |
| 22 | Keyboard: pause all | Press `Alt+Shift+P` | Every playing tab pauses, embeds included |
| 23 | Keyboard: mute all | Press `Alt+Shift+M` twice | Browser tab audio muted everywhere audible, then the extension-muted tabs unmute (player mute states untouched) |
| 24 | Keyboard: rows | Focus a card's play button, press `↓` / `↑` | Focus walks cards with a visible ring, wrapping at the ends |
| 25 | Keyboard: seek | Focus a card, press `→` then `←` | Media skips +10 s / −10 s |
| 26 | Keyboard vs sliders | Tab to any slider, press all four arrows | Slider adjusts with ↑ ↓ ← →; no card navigation, no ±10 s seek fires |
| 27 | Recently playing | Pause everything, close and reopen the popup | Paused media tabs stay listed (resumable) |
| 28 | Empty state | Nothing playing | Big `0`, "NOTHING PLAYING" |
| 29 | Appearance | Settings → Appearance: click System, Light, Dark | The whole popup repaints immediately (cards, popovers, switches, disabled controls); System is the default; the choice survives close/reopen. No theme-coloured gap around the square browser frame |
| 30 | Cross-origin embed / plan 033 | Open the fixture's real cross-origin YouTube embed manually when network and consent permit; follow docs/FRAME_ORIGIN_ADAPTER_SPIKE.md's smallest observation | Generic iframe media may be counted/controlled. Record that embedded document's frameId+documentId/getFrame URL, actual Previous/Next eligible/hidden/disabled states and feature-detected private methods. Runtime adapter selection is unchanged and **PENDING operator acceptance**: neither supported nor proven infeasible; absent surfaces stay disabled/element-only. Do not infer support from top-level YouTube or local mocks |
| 31 | Settings view | Click the gear in the header | Settings replaces the media list as its own view; Back is focused on open and leaving returns focus to the gear. **General** holds Appearance, three toggles and real pause-all/mute-all shortcuts from `chrome.commands.getAll()` (`Not set` when unassigned) with Change opening `chrome://extensions/shortcuts`. **Song identification** holds service, AudD key (Enter saves, brief `Saved`), last-status line (e.g. `Last match: Midnight City, 10:56 PM` or one plain error sentence), Try now, and the identify shortcut with its own real binding and Change. Clicking the gear again toggles back; `Esc` and Back return to the list |
| 32 | Auto-pause on open | Enable the toggle, play media in a tab, reopen the popup | Every playing tab pauses as the list appears; badge drops accordingly |
| 33 | Badge toggle | Play media, toggle the badge off / on | Badge disappears and reappears immediately, without reopening the popup |
| 34 | Recently-playing toggle | Toggle off while paused media cards are listed | Those cards leave immediately; next open lists only sound/muted/pinned tabs |
| 35 | Popovers | Open volume, then boost, then a menu; click elsewhere; press `Esc` | Only one popover open at a time; click-away and `Esc` close it |

## Global speed

| # | Feature | How to test | Expected |
|---|---|---|---|
| 36 | Global bar | Look under the header | `SPEED − 1.00× + ↺`; reset disabled at 1.00×; `−`/`+` disabled at 0.25× / 16.00× |
| 36b | High-speed range | Set 2×, 4×, 8×, 16× (global or per card) on a video | Playback really runs at the requested rate (watch the video speed, not just the readout); the card shows the actual element rate. YouTube's own speed menu may still display 2× — that is its menu cap, not the playback rate |
| 37 | Global stepping | Click `+` twice | `1.50×`; playing media in every inheriting tab speeds up within a second |
| 38 | Global persistence | Set 1.50×, restart the browser, reopen | Bar shows `1.50×`; new media starts at 1.50× |
| 39 | Applies to new media | Start a paused video with global at 1.50× | It plays at 1.50× from the start |
| 40 | Applies to new pages | Set the global speed FIRST, then open a fresh tab and play media | Plays at the global rate from the start — the tab receives the policy on its first injectable document even though it did not exist when the speed was chosen |
| 40b | Player announce reset | On YouTube, set global 2×, open a video (or click Next) | The video plays at 2.00×, not 1.00×: the player's own 1.00× initialization write is re-stamped, not adopted as an override |
| 41 | Reset global | Click `↺` | Back to `1.00×`; inheriting media returns to 1.00× |

## Per-page speed overrides

| # | Feature | How to test | Expected |
|---|---|---|---|
| 42 | Card stepper | Click `+` on one card | That tab's media changes 0.25×; other tabs unaffected |
| 42b | Step from observed | With the card showing a site-set 1.10× (see #47), click `+` | It steps to `1.35×` — 0.25 from the observed rate, not snapped to the grid |
| 42c | Disabled adapters | On a non-adapter site | Prev/next stay in place in the timeline, grayed and unclickable; tooltips explain; ±10 s disable on live streams |
| 42d | Adapter disabled state | On YouTube with no next video (end of a playlist) | The next button reflects the site's own disabled state where the site exposes it |
| 43 | Override marker | With an override active | Value accent + dotted underline; `↺` appears; tooltip names both rates; global bar counts `1 PAGE OVERRIDE` |
| 44 | Global doesn't fight it | Change the global speed | Overridden tab keeps its rate; inheriting tabs move |
| 45 | Native player respect | On YouTube, pick 1.5× in the site's own speed menu | Card shows `1.50×` as a page override and never snaps it back |
| 45b | Extension speed reaches YouTube's menu | Set a page speed from the card stepper (or the global bar) on YouTube | The video plays at the requested rate AND YouTube's own speed menu/indicator follows where its internal player methods exist (the adapter uses the feature-detected internal `#movie_player` interface — undocumented and changeable, not the official IFrame API). YouTube's menu tops out at 2.00×; above that the media still runs faster and the card shows the element's real rate |
| 45c | Extension volume reaches YouTube's indicator | Move the volume slider on a YouTube card | The audio changes and YouTube's own volume UI follows through the same internal player methods; the popup readout shows the value that actually landed. Without those methods the element volume still applies and the readout stays truthful |
| 46 | Exact rates | Site sets 1.10× (e.g. via its menu or JS) | Card shows `1.10×` — never rounded to the 0.25× grid |
| 47 | Observed rate at 1.00× | Global 1.00×, no override; a site plays at its own non-default rate | Card shows the site's actual rate (tooltip: "Website-set rate") — not a false `1.00×`; a step from the card builds on that rate |
| 48 | Reset to global | Click the card's `↺` | Media returns to the global rate; override marker gone |
| 49 | Override persistence | Set an override, close/reopen the popup | Card still shows it; media still at that rate |
| 50 | Navigation clears | With an override, navigate the tab elsewhere | Override gone; new page inherits global |
| 50c | SPA keeps the override | On YouTube, set an override, click to another video (no full reload) | Override survives; the new video follows it — including when the player writes its own 1.00× while setting the next video up (the policy belongs to the document, not the element) |
| 50g | Reload clears the override | Set an override, press Ctrl+R | The override is gone (a reload is a new document); the page inherits global |
| 50h | Hash keeps the override | Set an override, follow an in-page anchor (`#section`) | The override and the applied rate survive |
| 50i | Iframe media | Page with an embedded same-origin player; change speed with the site's control inside the frame | The card adopts the frame's rate as the page override (current frame documents are accepted) |
| 50j | Silent existing tab | Open a page with no media and leave it silent (not audible/muted/recent/pinned); set global 2×; start a video there | The video starts at 2.00×; resetting global returns later media to 1.00× |
| 50d | Source change keeps the rate | With a policy active, make the site reload its source (quality switch, next episode in-place) | The element returns to the policy rate (defaultPlaybackRate stamping) |
| 50e | Reset reaches paused media | Set an override, pause the media, reset to global | The paused element moves to the global rate immediately; on resume it does not jump back |
| 50b | Managed tab stays governed | Global 2×, then pause the media and let the tab age out of the recent list; reset global to 1× | The tab's media still returns to 1.00× — previously managed tabs hear the policy even when detection no longer lists them |
| 50f | Rapid use stays consistent | Change global speed several times quickly while media plays and native rate changes happen; then step a page speed three times fast | Final values equal the last choices; nothing drifts back to an older rate |

## Tab volume boost

| # | Feature | How to test | Expected |
|---|---|---|---|
| 51 | Boost chip | Look at cards | The **viewed tab's** card shows an enabled `100%` pill (distinct from the volume speaker); background tabs' chips are disabled with "switch to this tab first" — the platform only allows capture targets with the activeTab grant |
| 52 | Enable | With the media tab in front, open the boost popover and move the slider to 250 % | Browser shows the tab recording indicator; chip turns accent `250%`; audio gets louder |
| 53 | **Audibility (ears required)** | Listen while boosting a tab | Sound at normal level at 100 %, louder above, **not silent, not doubled, not leaking from other tabs** |
| 54 | Gain updates | Drag the slider while active | Loudness follows smoothly; no clicks, no restart of the pipeline |
| 55 | Volume independence | Change element volume / mute the tab while boosted | Output scales with them (multiplicative, like a mixer); boost value unchanged |
| 56 | 100 % stops the pipeline | Drag the active slider back to 100 % (or press Reset) | Recording indicator disappears; chip back to quiet `100%`; offscreen document released (no leftover audio graph) |
| 57 | Distortion warning | Boost to 500–600 % | Audible distortion possible; limiter tames the worst peaks — the popover warns about this |
| 58 | Popup close | Close the popup while boosted | Boost keeps working (offscreen owns it); reopen shows the active state truthfully |
| 59 | Navigation keeps the boost | Start a boost, then navigate the boosted tab: a link, SPA pushState, hash change, hard reload, or a different site | Boost keeps working and the chip stays active — capture is tab-level and does not restart. Only Reset to 100 %, tab close, or the stream ending stops it |
| 59b | Repeated use | Boost → adjust several times → reset to 100 % → boost again | Exactly one capture pipeline at a time; reset releases it fully; the restart starts a fresh capture cleanly (`npm run verify-capture` exercises this with real clicks) |
| 59c | Reset/stop while starting | Drag above 100 %, then immediately Reset to 100 %; repeat normally, then start again | Reset/stop cancels that pending request: no orphaned capture/leak/indicator, no stuck "starting", and the following start works. No delayed Promise or asynchronous fault injection is required for this acceptance pass |
| 59g | Navigation while starting | Start above 100 % and immediately follow a real link or reload without resetting | Navigation does **not** cancel startup: the same tab's capture becomes/stays active and boosted, through full, same-document and cross-origin navigation; Reset still stops it. Distinguish this from #59c |
| 59d | Toolbar invocation grants capture | Click the real toolbar icon and start boost on the viewed tab | Capture starts under the declared `activeTab` grant (this exact path — a real toolbar click — is the one automation cannot perform; `npm run verify-capture` records the programmatic refusal otherwise) |
| 59e | Startup deadline (only if encountered) | If a real capture start hangs or fails slowly, observe it; no fault injection is required for the normal acceptance pass | After ~12 s the chip shows a truthful error; no recording indicator lingers; a retry works |
| 59f | Failure cleanup (only if encountered) | If capture refuses/fails naturally, watch for a few seconds | The browser recording indicator disappears; the offscreen document is released (the popup never claims active) |
| 60 | Tab close | Close a boosted tab | Boost state clears; nothing lingers |
| 61 | Failure truth | Open the popup programmatically or on a page without the invocation grant | Popover shows the browser's capture error; chip never fakes "active" (also exercised by `npm run verify-capture`) |
| 62 | Two boosts | Boost a tab, switch to another media tab, boost it too | Each tab's audio scales independently; exactly one offscreen document serves both |
| 63 | Long pause | Boost a tab, pause its media for minutes, resume | The pipeline survives the pause (offscreen uses the USER_MEDIA reason — no 30 s silence shutdown) and the resumed audio is boosted |

## Song identification

| # | Feature | How to test | Expected |
|---|---|---|---|
| 64 | Identify button | Look at the header; click the note icon twice | A music-note icon sits immediately left of the gear (same size/stroke); it opens Songs, focuses Back, and clicking it again toggles back to the media list; Back returns focus to the note button |
| 65 | Auto listen | Play audio in the current tab, click the note icon | Listening starts on open: one accent status card with tab title · site, small animated bars (static with reduced motion), `Listening. N of 12 s` (or `Matching.`), Cancel |
| 66 | Idle / Listen row | Current tab silent, open Songs | One `Identify this tab` card with the tab title and Listen button (no idle row stacked above results); clicking Listen starts listening |
| 67 | Match card | Identify a well-known song | Burgundy card with 56 px artwork, 15 px/590 title, 12 px muted artist, 11 px muted album; row 1 Copy (primary) + Listen again; row 2 equal-width plain-text YouTube, Spotify, Apple Music, plus Shazam only when a link was returned. No brand artwork |
| 68 | History | Identify two different songs | One rounded container with hairline dividers: artwork, title, artist, 11 px muted `time · site` (today shows time, yesterday `Yesterday`, older `Dec 14` plus year if different), ⋯. Footer shows song count left and borderless Clear all right |
| 69 | Row actions | Expand a history row | 3-column grid of equal plain-text buttons (Copy `Artist – Title`, YouTube, Spotify, Apple Music, Shazam when returned, Source — YouTube adds `t=`); below, one line with **Add note** / **Edit note** left and Delete right-aligned in danger red |
| 69b | Note preview and full note | Add or seed a multi-line note on a history entry; collapse and expand it | Collapsed row shows the first line under the meta at 11 px `--muted`, truncated with ellipsis; expanded row shows the whole note with line breaks preserved; no HTML is interpreted (type `<b>x</b>` and see literal text) |
| 69c | Note editor | Expand a row → Add note; type multi-line text; try Ctrl/Cmd+Enter, Escape, Cancel, Save, and saving only whitespace | Textarea has 3 rows and max 500 chars with Save/Cancel; Ctrl/Cmd+Enter saves; Escape closes only the editor (row stays expanded); Cancel discards; saving whitespace removes the note and returns to Add note; a storage re-render/new identification while typing keeps the draft and focus |
| 69d | Note persistence and export | Re-identify the same song in the same tab; search for note text; export CSV/JSON/Copy as text | The note survives the re-identification; search matches note text; CSV has a Note column with formula prefixes defused; JSON includes `note`; Copy as text includes the note; saving while a new identification arrives cannot lose either change |
| 70 | Dedupe | Identify the same song twice in the same tab within 10 min | The existing entry updates (no duplicate row) and keeps its note |
| 71 | Search / Export | Type in the search field; run Export CSV, JSON and Copy as text | The list filters on title/artist/album/site/note; CSV downloads with a UTF-8 BOM (`EF BB BF`), quotes every field, has Title/Artist/Album/Identified at/Source URL/Link/Note and defuses `= + - @` prefixes; JSON is the entry array with notes; text copies readable lines including notes |
| 72 | Clear all | Click `Clear all` | An inline confirm appears; Clear empties the history, Cancel keeps it |
| 73 | Empty history | Fresh profile, open Songs | Search, Export and the footer are hidden; `No songs yet` with `Press the note button while something is playing.` |
| 74 | No match / Nothing audible | Identify an unknown jingle, then silence | Two distinct neutral results: `No match` (Retry) and `Nothing audible` (Retry); `Try with AudD` appears only when an AudD key is saved |
| 75 | Service error / timeout | Disconnect the network, stall a request past 10 s, trigger HTTP 429, or use a bad AudD key; then identify | Plain title + one sentence (request timeout, connection failed, `Shazam is limiting requests. Try again shortly.`, AudD key/refusal), Retry, Try with AudD only when a key is saved and the service wasn't AudD, and Details toggling the raw message. A provider timeout never reads `Capture timed out` |
| 76 | Capture refused | Start identification without the toolbar invocation grant, while another capture is active, or on a protected page | Plain translations: `Something else is capturing this tab.` / `Open Media Control while on this tab, then try again.` / `Chrome doesn't allow listening to this page.`; raw text only behind Details; never a fake listening state |
| 77 | Boost during identify | Start listening, then start a boost on the same tab | Boost wins: identification is cancelled, its tracks released, then the boost capture starts |
| 78 | Popup close mid-listen | Start listening, close the popup, reopen Songs | Progress or the result is still shown (session state); the run finished on its own and a match is in history. While listening ticks arrive, an expanded history row and search focus/typed text do not rebuild |
| 79 | Badge while listening | Start listening with media playing; repeat with playing-count badge off | Toolbar badge shows `…` in both cases; after the run it returns to the playing count (or disappears when the setting is off) |
| 80 | Identify shortcut | Press `Alt+Shift+I` on a playing tab | Identification runs without the popup; badge shows `…`, then `✓` on a match or `!` otherwise for 4 s before restoring the count; the result lands in history. Opening the popup within 60 s lands on Songs without auto-starting; after 60 s it lands on the media list |
| 81 | Service setting | Settings → Service: pick AudD before saving a key | AudD is disabled until a key exists; Shazam is the default and the choice persists |
| 82 | AudD key | Type a key and press Enter; reopen settings; remove it | Enter saves, clears the input and shows `Saved` briefly; the key is never shown again (masked); Remove clears it and the service returns to Shazam |
| 83 | Status + Try now | After an identification, open Settings; click Try now | Status reads `Last match: <title>, <time>` or one plain error sentence; Try now opens Songs (Back focused) and listens to the current tab; Back returns focus to the note toggle when the hidden Try-now opener is no longer visible |
| 84 | Shortcut rows | Settings → General and Song identification | General lists only real pause-all/mute-all bindings from `chrome.commands.getAll()` (`Not set` when unassigned) with Change; Song identification shows the real identify binding with Change. Change opens `chrome://extensions/shortcuts`; remapping updates the rows |
| 85 | Result scoping | Identify on page A, navigate to page B, reopen Songs; also wait >5 min on the same URL | Stored result/error is hidden (idle card) when the URL differs or it is older than 5 min; listening/matching states stay visible regardless |
| 86 | Rate-corrected Source | Play at 2×, identify after ~4 s of capture, expand the row's Source | The YouTube `t=` position is match-time position minus captured seconds × playback rate (8 s earlier here), floored at 0 |
| 87 | Broken artwork fallback | Use a missing or failing cover image in a match and in history | Match card shows the note-icon tile; history row shows the title's letter tile; no broken-image glyph |
| 88 | Settings/note toggle focus | Open Songs, return, open Settings via gear, return; use `Esc` inside either view | Back receives focus on open; leaving returns focus to the button that opened the view (or note toggle fallback after Try now); `Esc` closes menus/note editor/expanded rows before leaving the view |

## YouTube cleanup

All four switches live in Settings → **YouTube** and are off by default.

| # | Feature | How to test | Expected |
|---|---|---|---|
| 89 | Defaults | Fresh install, open youtube.com | Hidden switches are all off; home feed, related, end screens, Shorts shelves/sidebar and Shorts links behave normally; no /shorts redirect |
| 90 | Hide Shorts: home, subscriptions, channel | Turn on Hide Shorts; browse home, subscriptions and a channel with Shorts | Shorts shelves (`ytd-rich-shelf-renderer[is-shorts]`, `ytd-reel-shelf-renderer`) disappear; channel Shorts tab disappears; other shelves/videos stay |
| 91 | Hide Shorts: sidebar and mini-sidebar | Turn on Hide Shorts while the sidebar (signed in) and mini-sidebar (signed out/collapsed) are visible | The Shorts entry disappears from both; Home/Subscriptions stay |
| 92 | Hide Shorts: search | Search for a term with Shorts results | Shorts shelves (`grid-shelf-view-model` with /shorts/ links, `ytm-shorts-lockup-view-model`) and Shorts items disappear; regular video results stay |
| 93 | Shorts link redirect | Open a `/shorts/ID` link directly, and navigate to a Shorts link from inside YouTube (SPA) | It opens `/watch?v=ID`; Back returns to the previous page (no redirect loop); turning Hide Shorts off leaves `/shorts/ID` alone |
| 94 | Hide home feed | Turn on Hide home feed | Home recommendations and category chips disappear; search results and subscriptions remain |
| 95 | Hide related videos | Turn on Hide related videos; watch a normal video, a playlist and a live stream | Recommendations beside/below the player disappear; the playlist panel, live chat and the description remain |
| 96 | Hide end screens | Turn on Hide end screens; play/seek near the end of a video and show card teasers | End-screen cards, suggestion grid and info-card teaser disappear; `.ytp-next-button`, `.ytp-prev-button` and all player controls stay visible |
| 97 | Apply without reload | Toggle each YouTube switch while a YouTube tab is open | The page updates immediately through `storage.onChanged`; no reload needed |
| 98 | Next/previous adapters | With all cleanup switches on, use the popup's Next/Previous on a YouTube playlist | Track identity changes and Previous returns; the player's own controls were never hidden |
| 99 | Signed in / out | Repeat #90–#98 signed out and signed in | Selectors work in both states; record any selector that cannot be observed (signed-in sidebar is not automatable without an account) |

## Away timer

All timer settings live in Settings → **Away timer** and are off by default.
Helper text follows the mode: Off `Pause everything automatically.`, When I'm
away `Watching without touching the mouse or keyboard counts as away.`, After
a set time `Pauses when the time is up, whether you're here or not.` Duration
is hidden while the mode is Off.

| # | Feature | How to test | Expected |
|---|---|---|---|
| 100 | Defaults, layout and custom validation | Open Settings | Mode Off (default) shows the Off helper copy and hides Duration; choose When I'm away → helper switches to the watching copy and Duration (30 min) appears; choose After a set time → timer helper copy appears; 15/30/60/Custom options; Custom reveals hours field 0.5–12 step 0.5; `0.3` clamps to `0.5`, `13` clamps to `12`, empty/invalid reverts; returning to Off hides Duration/Custom; nothing pauses with mode Off |
| 101 | When I'm away: idle | Choose When I'm away, play media, leave mouse/keyboard untouched for 60 s | `chrome.idle` becomes idle; an alarm is set for the rest of the duration (duration − 60 s); the popup shows `Pausing at <time> · Cancel` |
| 102 | When I'm away: active again | While that countdown runs, move the mouse/type | Chrome reports active; alarm/countdown clear, the row disappears, nothing pauses |
| 103 | When I'm away: locked | Play media, choose When I'm away, lock the screen | Media pauses immediately (no waiting for the duration); the next popup shows `Paused while you were away · Dismiss`; Dismiss hides it once |
| 104 | When I'm away: fires | Let the idle alarm fire | Media pauses through the shared Pause-all path; mode stays When I'm away; notice appears |
| 105 | After a set time | Choose After a set time (15/30/60/custom) whether present or not | One countdown starts; row shows `Pausing at <time> · Cancel`; choosing a new duration restarts it; when it fires media pauses and Mode returns to Off |
| 106 | Cancel | Click Cancel on a countdown row (both modes) | Countdown/alarm clears with no pause; After-a-set-time returns Mode to Off; When-I'm-away keeps the mode for the next idle period |
| 107 | Pause semantics | Trigger either timer pause with several media tabs, muted tabs and a paused tab | Only playing/recent media tabs are paused via the existing Pause-all path; no tab is muted or closed and nothing auto-resumes |
| 108 | Startup and suspension | Set a countdown, close/reopen the browser; also let the service worker sleep during a countdown | Browser startup clears the countdown/alarm and resets After-a-set-time to Off (When-I'm-away preference stays); worker suspension does not lose a running countdown because state is in storage and scheduling is in `chrome.alarms` |

**Known caveats:** DRM sites may refuse element-level seek; closed shadow
roots and WebAudio-only playback are invisible to every extension in this
category; `chrome://` pages can be muted but not controlled; MediaStream
(`srcObject`) live previews cannot hold a playbackRate and are skipped by the
speed manager; the browser or OS may claim a suggested shortcut
(remap at `chrome://extensions/shortcuts`); the speed manager
adopts a page-originated rate change after the media has settled, including a
site re-applying the rate last chosen in its own menu on a later video (the
browser does not expose the difference) — writes made while a new video is
still initializing are treated as setup and re-stamped, so a player's own
1.00× announcement does not clobber the policy; the card shows what actually
happened and the reset button is the escape hatch. Boost capture requires the
`activeTab` grant on the target tab (declared in the manifest; a real toolbar
invocation grants it) — starting capture on a background tab is refused by the
browser, which is why the control is gated to the viewed tab. A site that owns its player UI and ignores the standard `volumechange`/`ratechange`
events is synchronized only through a feature-detected adapter: on YouTube the
extension uses the first-party player's **internal** `#movie_player` methods
(undocumented, not the official YouTube IFrame Player API, and changeable — the
adapter no-ops safely when they are missing). Spotify and SoundCloud's web
players expose no reliable public API for this, so their native UI
synchronization is unsupported; the popup readout and element state stay
truthful while the site keeps its own indicator. Verify YouTube's
menu/indicator sync by hand (#45b, #45c). The action popup's outer frame is
browser-owned and square on Chrome; the document paints the theme paper edge to
edge (no gap) and the rounded cards/popovers are the inner surface. Verify
visually with the extension loaded, in both themes. Song identification is
current-tab only (the same `activeTab` rule as boost) unless the tab is already
boosted, and runs one capture at a time. Shazam's endpoint is unofficial: it
may break, rate-limit or be against its terms, and only the fingerprint is
sent. AudD is the official option with your own key: it receives a short audio
Clip and spends quota, so it is never used automatically. YouTube cleanup
selectors are page-DOM dependent and may change when YouTube redesigns;
the content script matches `*://www.youtube.com/*` only, and the four switches
default to off. Signed-in-only selectors (sidebar `ytd-guide-entry-renderer`,
subscription Shorts items, and any signed-in-only shelves) need an operator
check with a signed-in profile; the automated real-site pass is signed out.
Selectors not observed live in that pass: `ytd-rich-shelf-renderer[is-shorts]`
(no such shelf rendered; `ytd-reel-shelf-renderer` was observed hidden on a
separate live channel pass), `.ytp-ce-element` (not on the tested video),
a mounted `ytd-live-chat-frame` (`#chat-container` stayed visible), and legacy
fallback selectors (`tp-yt-paper-tab`, `ytd-tab-renderer`, `ytd-video-renderer`,
`ytd-grid-video-renderer`, `ytd-rich-item-renderer` / `yt-lockup-view-model`
Shorts variants, mini-guide aria-label variant). `.ytp-cards-teaser` exists but
is already `display:none` at rest. The away timer depends on Chrome's idle
detection and alarms while the browser is running; if the browser is closed the
countdown is cleared on next startup rather than firing retroactively. Loop is
element-level: it follows the media element and is cleared by our injected
guard on a YouTube `v` change or a URL change elsewhere (even with the popup
closed); a loop set by the page is never cleared automatically. Ad suspension
relies on the `.ad-showing` marker. Pause uses a 3 s hold over stale
`tab.audible`; after the hold the row re-reads the tab truth once.
