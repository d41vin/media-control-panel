# Plan 022: Make previous/next truthful, frame-correct, and track-refreshing

> **Executor instructions**: Implement each step with its regression tests, honor STOP conditions, and touch only in-scope files. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/popup.js extension/lib/adapters.js extension/lib/page.js test/mock-chrome.js test/popup-mock.html test/background-mock.html scripts/e2e.mjs scripts/check.mjs scripts/youtube-check.mjs`
> STOP if the transport snippets below no longer match live code.

## Status
- **Priority**: P1
- **Effort**: M/L
- **Risk**: MED (frame ownership and SPA timing affect every adapter host)
- **Depends on**: plans/021-browser-rig-startup-recovery.md and plans/031-browser-tooling-portability.md (reliable live endpoint/worker identity)
- **Category**: bug / tests / tech-debt
- **Planned at**: commit `6d3d44f`, 2026-11-23
- **Covers findings**: 1, 2, 3, 4

## Why this matters
The user reports intermittent previous/next failures. Current code can enable a control when no matching site button exists, detect capability in one frame and click another, click stale hidden/disabled elements while reporting success, and leave the previous track's metadata after a real transition. Tests mostly count clicks or pings rather than proving a track change. Make one end-to-end contract: capability and execution share a selector and frame, an action reports only a real eligible click, and every action reconciles the card to fresh track identity.

No claim is made that Spotify/SoundCloud selectors work on their current live sites without evidence; unsupported states must remain truthful.

## Current state
- `extension/lib/adapters.js:26-66` implements six selector-specific functions; `:218-248` repeats the selectors as `nextSel`/`prevSel`. Each returns `{acted:true}` after `querySelector(...).click()` without checking visibility/disabled state.
- `extension/popup.js:1012-1031` treats unknown capability as enabled; `:1521-1534` discards injection results and schedules only `pagePing`; `:1637-1642` targets primary/all frames.
- `extension/popup.js:1706-1729` discards `siteButtons` when no button is found in any frame; `:1687-1694` retains old state when `siteButtons` is null; `:940-949` changes URL/adapter without invalidating capability.
- `extension/lib/page.js:169-181` pings playback/time/volume/rate/PiP/button state, not title/artwork. `popup.js:987-995` prefers the old probe's media title over an updated tab title.
- `test/mock-chrome.js:309-349` executes every requested frame against one document; `scripts/harness.mjs:425-446` checks one YouTube-next click plus a ping; `scripts/e2e.mjs:1050-1106` directly tests YouTube-next and static selector states.
- Injected functions must be self-contained (`Function.prototype.toString`), with inputs passed through `args`. `scripts/check.mjs:161-174` enforces this.
- Design rule (`docs/DESIGN.md:410-415`): prev/next retain their timeline position and disable when unavailable; never hide or no-op deceptively.

## Commands
| Purpose | Command | Expected |
|---|---|---|
| Static contracts | `npm test` | all serialization/drift/message checks pass |
| Mock coverage | `npm run harness` | all old and new adapter cases pass |
| Browser integration | `npm run e2e` | adapter and all unrelated executed assertions pass once preceding rig recovery lands |
| Live YouTube | `npm run youtube-check` | if reachable, labelled playlist checks pass; otherwise a named environmental SKIP/failure, never a false pass |

## Scope
**In scope**:
- `extension/popup.js`
- `extension/lib/adapters.js`
- `extension/lib/page.js` only if a probe result requires an explicit identity/state field
- `test/mock-chrome.js`, `test/popup-mock.html`, `test/background-mock.html`
- `scripts/check.mjs`, `scripts/e2e.mjs`, `scripts/youtube-check.mjs`
- `scripts/harness.mjs` for parameterized assertions
- One new local transport fixture under `test/` if needed

**Out of scope**:
- General ping/probe generation redesign and cross-frame primary-media selection (plan 023 owns those; this plan may add narrow adapter-action tokens that plan 023 can generalize).
- YouTube sync-clock and speed-manager changes (plans 024/025).
- New adapter hosts, private YouTube next/previous APIs, broad selector heuristics, or blind retries.
- Final release documentation/count updates (plan 032).

## Git workflow
Use `advisor/deep-2026-11-23`; commit logical units with messages such as `fix(adapters): bind transport availability and execution`, `fix(popup): refresh track identity after adapter actions`, and `test(adapters): cover every selector mapping`. No push/merge.

## Steps
### 1. Make each selector mapping single-sourced and eligibility-checked
Replace the six duplicated click implementations with one self-contained injected transport function (or an equally small design preserving the static guard) that receives the direction's `nextSel`/`prevSel` explicitly through `args`. It must:
- inspect all matching candidates deterministically, not blindly click the first;
- exclude hidden, `hidden`/`aria-hidden`, zero-layout, native-disabled, and `aria-disabled` controls using the same semantics as `pageProbe`;
- return `{acted:false, found:false|true, disabled:true}` when no eligible control exists;
- click exactly one eligible control only on the success path, returning `{acted:true}` as a click outcome—not as proof that a remote site changed tracks.

Update `adapterFor` output and `scripts/check.mjs` so the production table remains serialization-safe and selector drift is checked. Do not allow injected code to close over `ADAPTERS` or another module binding.

**Verify**: `npm test` → exit 0, including all injected-function checks.

### 2. Preserve explicit availability and its frame per direction
Change probe reduction so “completed probe, neither button found” retains the explicit `{found:false,disabled:true}` result instead of becoming `null`. For each direction, retain the capability-bearing frame ID; if controls exist in multiple frames, prefer the primary media frame only when that direction is actually eligible there, otherwise use one deterministic capability frame. Keep next and previous ownership independent.

`updateRow` must disable an adapter button until a current probe confirms an enabled control and must distinguish checking/absent/no-track states in its tooltip. Invalidate adapter state and old probe targets on relevant URL/document changes; do not carry one site's result into another adapter or document. Revalidate on the existing focus/return reconciliation without adding a paused-card polling loop.

**Verify**: new popup tests for initial absence, both buttons absent, enabled→hidden→enabled, and supported-site navigation prove no unknown/stale enabled control remains.

### 3. Execute in the capability frame and reconcile every outcome
`runAdapter` must execute the selected function with the selected selector and `{tabId,frameIds:[capabilityFrameId]}`. Do not use `allFrames:true` for transport and do not target a frame merely because another capability was found there.

Consume rejected injections and `{acted:false}`. After either success or failure, run a bounded full `probeTab` reconciliation to update title, artwork, media/frame identity, and button state; success must not rely on `pagePing` for track metadata. Disable immediately on a truthful unavailable outcome. Avoid blind retries; one fresh probe is sufficient. Add a narrow action/read token if necessary so a late result cannot reinstall the old track; plan 023 will extend this ordering discipline to every popup read.

When a tab URL/title change implies a track/document transition, invalidate stale identity and re-probe rather than letting the old media title outrank the new tab title.

**Verify**: fixture tests must demonstrate capability in a non-primary frame clicks exactly once there, all-frames duplicate clicks cannot occur, `{acted:false}` disables/reconciles, and a successful skip updates track ID/title/artwork/time/button state.

### 4. Test all six mappings through production wiring and add honest live coverage
Upgrade the mock to support distinct documents/elements per frame and deferred scripting where needed. Parameterize YouTube previous/next, Spotify previous/next, and SoundCloud previous/next through the adapter table and real popup injection route. Assert actual fixture track transitions and metadata—not merely selector strings, click counters, or a scheduled ping.

Extend real Chrome fixture coverage to click the popup through `chrome.scripting.executeScript`, not direct `ADAPTERS.youtube.next()` calls. Add to `youtube-check` a labelled playlist scenario when reachable: first-video Previous disabled, Next changes video identity, Previous returns to the original identity. A consent/network/playlist limitation must be reported explicitly as unverified; do not fabricate a pass or add Spotify/SoundCloud live claims.

**Verify**: `npm run harness` → all six mappings and failure/frame cases pass; `npm run e2e` → popup transport and existing assertions pass; `npm run youtube-check` → live checks pass or remaining environmental limitations are named.

## Test plan
- Happy path for each adapter/direction through production selector+function wiring.
- Absent, hidden, native-disabled, `aria-disabled`, zero-layout, and multiple-candidate cases.
- Two media frames with capability outside the primary frame; prove exactly one click in the capability frame.
- Action returns false/rejects; card never stays falsely enabled.
- Completed probe with neither selector present; paused rows and URL/host transitions.
- Actual track change updates title/artwork/times and does not leave stale mediaSession identity.
- Existing transport disabled-state, playback, speed, volume, and PiP assertions remain green.

## Done criteria
- [ ] One production selector mapping drives both availability and execution for all six directions.
- [ ] Unknown/absent/stale/disabled states never render as actionable controls.
- [ ] Capability and click frame IDs agree; injection result and rejection cause reconciliation.
- [ ] A successful fixture track transition fully refreshes card identity and controls.
- [ ] Parameterized six-direction tests and multi-frame/failure tests pass in the harness and real Chrome path.
- [ ] Live YouTube navigation is verified if reachable, with honest named limitations otherwise.
- [ ] `npm test` and relevant suites show no regressions; no out-of-scope changes.

## STOP conditions
- Correct support requires a new host-specific private player API or undocumented selector family; report rather than guessing.
- Frame-aware behavior cannot be represented without redesigning primary-media tracking beyond this plan; hand that exact interface need to plan 023 before continuing.
- Live YouTube is blocked by consent/network/playlist availability after the plan 021 diagnostics identify it; complete deterministic coverage and record live verification as explicitly unexecuted.
- A fix would require weakening static serialization guards or changing unrelated speed/player-sync behavior.

## Maintenance notes
Future adapter changes must update only the production selector/capability table and its parameterized tests; never copy a selector into a second click function. A DOM click proves invocation, not remote track completion, so reconciliation remains mandatory. Plan 023 owns generic response generation and primary-media movement; plan 033 considers adapters for YouTube embedded on non-YouTube top-level sites separately.
