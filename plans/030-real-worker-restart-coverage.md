# Plan 030: Verify actual MV3 worker restart and session reacquisition

> **Executor instructions**: Add one focused real-worker lifecycle scenario after E2E is stable. Do not claim fresh-module mock pages are browser restarts. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- scripts/e2e.mjs test/background-restart.html scripts/harness.mjs`

## Status
- **Priority**: P2
- **Effort**: M
- **Risk**: MED (CDP lifecycle and test isolation)
- **Depends on**: plans/021-browser-rig-startup-recovery.md, plans/025-speed-policy-atomicity.md, and plans/029-honest-and-deterministic-browser-tests.md
- **Category**: test coverage
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers finding**: 21

## Why and current state
`test/background-restart.html:14-20` explicitly simulates restart with a fresh module instance and pre-seeded mock session storage; `scripts/harness.mjs:229-245` opens three such pages. These validate useful state transitions but not real worker suspension/wake ordering, CDP-session invalidation, extension event delivery or persistence. The actual startup reconciliation lives in `extension/background.js:1180-1197`. The Chrome 157 storage-context baseline failure demonstrates why this integration layer matters.

Keep deterministic mocks. Add a small real-browser complement, not a large duplicate suite.

## Scope
- `scripts/e2e.mjs` (real worker lifecycle helper and focused scenario)
- Optional one new local E2E fixture under `test/`
- `test/background-restart.html` comment only if needed to keep its simulation scope explicit

**Out of scope**: production lifecycle changes unless a reproduced defect is separately reported; full browser/OS restart, boost audio-quality checks, broad CDP refactor, deleting mock restart pages.

## Commands
- `npm test` and `npm run harness` → existing/mock contracts pass.
- `npm run e2e` → real worker is stopped/woken, target/session reacquired, persisted state and commands verified.
- `npm run e2e:headed` → same lifecycle scenario passes where capture-dependent checks are supported.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `test(e2e): cover real service-worker restart recovery`. No push/merge.

## Steps
1. Add diagnostics for worker target/session generation and extension ID. Stop the actual extension service worker through the browser-supported CDP mechanism (or explicitly terminate its target), verify the old session/target is gone, then wake it with a real extension event such as a tabs/runtime/storage/command path. Reacquire by intended extension ID; never evaluate through the stale session.
2. Before restart, establish a small persisted/session state set: global speed, a valid page override/revision/managed membership, pinned target and recent entry where applicable. After wake, verify storage survives as documented and a real page command enforces the current rate without stale rollback. Do not seed state by calling product-internal functions that bypass the behavior under test.
3. Include boost reconciliation narrowly: with no restorable active pipeline, a persisted non-active/orphaned startup must converge truthfully; do not claim capture survived worker/browser restart. Keep active capture assertions in their existing headed/capture suites.
4. Run the lifecycle case headless and headed, then all E2E sections serially. Ensure worker wake does not leave extra tabs/listeners and failure cleanup still closes the isolated browser.

## Done criteria
- [ ] The test stops and wakes a genuine MV3 worker, not a fresh module import.
- [ ] Old CDP session is proven unusable/removed and a new matching-extension session is acquired.
- [ ] Persisted speed/target/recent behavior is exercised via real events after wake.
- [ ] No false claim of restored capture; mock restart coverage remains and is labelled simulation.
- [ ] Headless and headed E2E pass with explicit environmental skips only.

## STOP conditions
- Chrome 157 exposes no reliable worker-stop mechanism through the existing CDP client; report attempted protocol outcomes rather than sleeping until an incidental stop.
- A real product restart defect is reproduced; stop and provide minimal state/event trace for a new plan.
- The scenario requires mutating user's normal browser/profile or non-isolated extension state.
- Test would depend on fixed sleeps as proof of worker death/wake; use target/event conditions.

## Maintenance notes
Any cached extension CDP session must be invalidated on actual worker lifecycle changes. Keep this as a focused integration complement to cold-race mocks; new persistence behavior needs at least one real-worker assertion when it changes restart truth.
