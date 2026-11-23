# Plan 023: Order popup reads and follow the current primary media

> **Executor instructions**: Preserve optimistic command behavior while ordering every asynchronous read. Run the new race tests before and after implementation. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/popup.js extension/lib/page.js test/mock-chrome.js test/popup-mock.html scripts/harness.mjs scripts/e2e.mjs`
> Plan 022 lands first; compare its live transport interfaces rather than assuming the old lines are unchanged.

## Status
- **Priority**: P1
- **Effort**: M/L
- **Risk**: MED/HIGH (shared snapshot and command-ordering logic)
- **Depends on**: plans/022-transport-reliability.md and plans/036-test-browser-profile-cleanup.md
- **Category**: bug / tests
- **Planned at**: commit `6d3d44f`, 2026-11-23
- **Covers findings**: 5, 6 and remaining stale-read cases in 2/3

## Why this matters
A popup can have a 1 Hz ping, adapter confirmation, volume-popover ping, focus reconciliation, and full re-probe in flight together. Responses currently mutate fields as they arrive, and only play/PiP receive limited timestamp checks. An older response can therefore restore obsolete volume, adapter availability, player mute, or frame targets. Separately, `pagePing` chooses the current playing element within the old primary frame, but the popup folds that state into the old primary element; same-frame and cross-frame player changes corrupt display and controls. Use sequence-based ordering and current media identity, not response arrival or millisecond ties.

## Current state
- `popup.js:1236-1297` starts a ping with `Date.now()`, mutates the primary element before awaiting MAIN-world player state, then commits adapter/player state without a latest-read check.
- `popup.js:1687-1703` assigns `rec.probe` before the limited stale decision; `probeTab` results can therefore replace newer snapshots.
- `popup.js:959-967,1238,1464-1466` uses inclusive millisecond comparisons; same-millisecond responses can pass as current. Command timestamps protect only selected fields.
- `page.js:167-180` chooses playing element B in a ping; `popup.js:1268-1278` writes B's state into old primary A; `popup.js:1240-1243` remains pinned to the old primary frame.
- `exec` and `targetFor` both target `rec.probe.primaryFrameId` (`popup.js:1398-1407,1637-1642`), so stale identity affects seek, volume, PiP, play and adapters.
- Existing mocks execute scripts synchronously and map every frame to one document, so they cannot model reversed Promise completion or independent frame elements.

## Commands
| Purpose | Command | Expected |
|---|---|---|
| Static checks | `npm test` | all pass |
| Deferred mock/race suite | `npm run harness` | new stale-response and media-switch cases plus old cases pass |
| Real Chrome | `npm run e2e` | same-frame/cross-frame switches and existing controls pass |

## Scope
**In scope**:
- `extension/popup.js`
- `extension/lib/page.js`
- `test/mock-chrome.js`, `test/popup-mock.html`
- `scripts/harness.mjs`, `scripts/e2e.mjs`
- One focused fixture under `test/` if plan 022 did not create a suitable one

**Out of scope**:
- Adapter selector/eligibility logic (plan 022; consume its interfaces).
- Background speed/boost lifecycle and page-manager internals.
- New polling of all frames every second or persistent content scripts.

## Git workflow
Continue `advisor/deep-2026-11-23`; use commits such as `fix(popup): discard superseded asynchronous reads` and `fix(media): follow primary playback across elements`. No push/merge.

## Steps
### 1. Add per-row command/read/document generations
Introduce monotonic counters independent of wall-clock time. Every full probe, ping, focus read, adapter reconciliation, and command receives a sequence number. A response may mutate a row only while the row is still installed, its page generation still matches, and no newer overlapping read/command owns the affected state. Check the guard after every asynchronous boundary; do not fold partial state before the final guard.

Keep intentional optimistic play/mute/volume/boost updates. Commands supersede older reads, while newer reads may confirm actual results. Replace inclusive `Date.now()` ordering for these paths with numeric generations; timestamps may remain display metadata only.

Implement one `refreshProbe`/apply wrapper so callers cannot assign `rec.probe` before checking freshness. Row removal and document transitions invalidate outstanding reads.

**Verify**: deferred mock tests resolve an older ping/probe after a newer one and show no rollback of volume, player mute, adapter state, media identity, or frame IDs. Same-millisecond command/read ordering is covered.

### 2. Return stable ping identity and detect primary movement
Include a stable frame-local element identity (for example the collector index used by `pageProbe`) in probe and ping data. The injection result envelope supplies frameId. `pagePing` should identify which element it actually read rather than letting the caller assume the old primary.

If the identity differs, or a play/pause transition can move primary selection, update/reconcile through a bounded full all-frame probe so another frame's newly playing element is discovered. Do not silently copy B's data into A. Re-run primary selection from the fresh snapshot and make `exec`, `targetFor`, PiP, adapter actions and readouts consume the same resolved target.

Preserve the single-frame 1 Hz ping for steady playback; only an identity/transition mismatch triggers the full re-probe. Avoid all-frame polling in the ordinary settled case.

**Verify**: tests must cover A pauses/B starts in the same frame and in another frame, element replacement, no-media re-probe, and volume/seek/PiP landing on B rather than A.

### 3. Make MAIN-world reads part of the same transaction
Fetch element and private-player state into local values, then commit both only if the originating read generation is still current. If a newer adapter action, volume command, probe, or navigation superseded the read, discard the entire snapshot. Preserve popover-open reads and drag suppression behavior.

**Verify**: hold a MAIN-world `readState` response while a newer command/read completes, then release it; the old player mute and adapter availability must not return. Slider dragging and quick mute stability remain green.

### 4. Run compatibility and race regression suites
Add deferred scripting controls to the mock without changing production APIs. Keep deterministic immediate behavior by default for old tests, and opt into reverse completion only in named race cases. Run static, mock and real Chrome suites serially.

**Verify**: `npm test`; `npm run harness`; `npm run e2e` all pass. If plan 030's real-worker coverage does not exist yet, do not claim it here.

## Test plan
- Old pagePing resolves after new pagePing; old MAIN read resolves last; old full probe resolves after navigation/new probe.
- New command in the same millisecond supersedes older reads without suppressing its own confirmation.
- Same-frame and cross-frame A→B playback movement; B's time/rate/volume/title targets update together.
- Adapter action reconciliation from plan 022 composes with generic sequence guards.
- Existing ghost-override, phantom-playing, paused-card, quick-mute, volume-drag, popover and keyboard controls remain green.

## Done criteria
- [ ] Every async popup snapshot has sequence/document ownership checks at each commit boundary.
- [ ] No old ping/probe/MAIN response can overwrite a newer state or reinstall a removed row.
- [ ] Ping identity cannot be folded into a different media element.
- [ ] Primary movement triggers bounded re-probe and all controls follow the new primary target.
- [ ] New deferred-race and same/cross-frame tests pass, with no persistent/all-frame polling introduced.

## STOP conditions
- Fix would require polling every frame continuously or adding persistent content scripts; return a bounded event-driven alternative for review.
- Plan 022's transport interface cannot be represented without modifying its selector/eligibility semantics; report the minimal interface mismatch.
- Existing optimistic command behavior regresses twice despite focused tests; stop with the exact race trace rather than weakening assertions.
- A required change enters background/offscreen code owned by another plan.

## Maintenance notes
All future asynchronous UI reads must use the generation helpers rather than adding new `Date.now()` comparisons. Stable identity must be preserved when adding probe fields or nested-shadow-root collection changes. Re-run the race cases after adapter/popover features and after plan 033's frame-origin adapter prototype.
