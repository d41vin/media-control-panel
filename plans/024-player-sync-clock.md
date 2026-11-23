# Plan 024: Expire YouTube player-sync suppression on one monotonic clock

> **Executor instructions**: Make the localized clock correction and add both sides of the timing regression. Do not alter other player-sync semantics. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/lib/adapters.js extension/lib/manager.js scripts/e2e.mjs test/player-sync.html`
> Plan 022 changes adapter transport code; ensure the `ytSyncPlayer` excerpts below still match before editing.

## Status
- **Priority**: P1
- **Effort**: S
- **Risk**: LOW/MED (echo suppression boundaries)
- **Depends on**: plans/022-transport-reliability.md only for file-level serialization, not behavior
- **Category**: bug / tests
- **Planned at**: commit `6d3d44f`, 2026-11-23
- **Covers finding**: 7

## Why this matters
`ytSyncPlayer` stamps an element with `Date.now()`, while `installSpeedManager` subtracts that value from `performance.now()`. The age is negative and remains below 750 ms forever. After one clamping sync, later genuine native rate choices can be re-stamped instead of becoming R5 overrides. The existing clamp test proves immediate echoes are suppressed but never proves a later native choice is accepted.

## Current state
`extension/lib/adapters.js:130-140`:
```js
el.setAttribute('data-mcp-player-sync', String(Date.now()));
p.setPlaybackRate(want);
if (!near(el.playbackRate, want)) el.playbackRate = want;
el.__mcpPlayerRate = want;
```
`extension/lib/manager.js:104-108`:
```js
const PLAYER_SYNC_WINDOW_MS = 750;
const playerSynced = (el) => {
  const at = Number(el.getAttribute?.('data-mcp-player-sync'));
  return Number.isFinite(at) && performance.now() - at < PLAYER_SYNC_WINDOW_MS;
};
```
The suppression branch at `manager.js:249-253` calls `applyTo(el,true)` and returns without reporting. `performance.now()` is already the manager's monotonic clock for settling (`manager.js:93-96`). MAIN and ISOLATED worlds in one document share its document-relative time origin; verify this in the real-browser regression.

`scripts/e2e.mjs:1477-1524` tests async clamp suppression and convergence, but not a native change after 750 ms.

## Commands
| Purpose | Command | Expected |
|---|---|---|
| Static | `npm test` | injected functions remain serialization-safe |
| Mock | `npm run harness` | no speed/player regressions |
| Real browser | `npm run e2e` | immediate clamp echo suppressed AND delayed native choice adopted |
| Real site | `npm run youtube-check` | existing rate/mute checks pass if live prerequisites are available |

## Scope
**In scope**:
- `extension/lib/adapters.js` (`ytSyncPlayer` timestamp only)
- `extension/lib/manager.js` (`playerSynced` boundary guard only)
- `scripts/e2e.mjs` and `test/player-sync.html` for the regression

**Out of scope**:
- Adapter transport/selectors (plan 022), speed revisions/mutation scans (plans 025/028), boost, popup architecture.
- Changing the 750 ms window or R4 settling rules without new evidence.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `fix(speed): expire player-sync echoes on one clock`. No push/merge.

## Steps
### 1. Add the regression before fixing it
After the existing immediate clamp/convergence scenario, wait beyond the settle and sync windows, make a genuine native rate choice distinct from both policy and global rate, and require the background to store it as an R5 page override. Also assert an invalid/future timestamp cannot suppress forever. Keep the existing immediate clamp assertion unchanged so the fix cannot simply remove suppression.

**Verify**: the new delayed-native case fails against the pre-fix code for the clock reason; the immediate clamp case passes.

### 2. Use one time origin and a finite age interval
Write `performance.now()` at the MAIN-world stamp. In `playerSynced`, compute age once and accept only:
```js
Number.isFinite(at) && age >= 0 && age < PLAYER_SYNC_WINDOW_MS
```
Malformed, absent, future, or stale timestamps must not suppress native reports. Do not use `Date.now()` on either side.

**Verify**: `npm test` → all checks pass.

### 3. Verify immediate and delayed behavior in a real document
Execute the existing clamp sequence and the new post-window native choice in the same real-Chrome player fixture. Confirm the element rate, popup display and stored override agree and no oscillation follows.

**Verify**: `npm run harness` and `npm run e2e` pass; `npm run youtube-check` runs if available with its named environment limitations.

## Test plan
- Run immediate clamp suppression before the delayed native-choice case in the same real document.
- Include absent, malformed, future and expired marker cases; preserve the independent settling window.

## Done criteria
- [ ] Immediate clamp/restore echo is suppressed and media converges at policy.
- [ ] A genuine native change after 750 ms is reported and becomes the page override.
- [ ] Absent/malformed/future/expired marker does not suppress; negative ages are rejected.
- [ ] Static, harness, and real-browser suites pass without changing other sync semantics.

## STOP conditions
- MAIN and ISOLATED clocks do not share a usable time origin in the actual browser fixture; report measured values and stop rather than reverting to mixed clocks.
- The delayed native change is still inside an independent 2 s settling window; wait for that declared window explicitly instead of deleting R4 behavior.
- A failure requires transport, popup, or background lifecycle edits outside this plan.

## Maintenance notes
Never compare epoch timestamps with document-relative timestamps. Keep both immediate-echo and delayed-native cases whenever modifying YouTube clamp markers, private-player synchronization, or policy settling windows.
