# Plan 026: Keep boost pipelines and AudioContext lifetime request-safe

> **Executor instructions**: Reproduce both ownership races with deterministic gates before changing production code. Follow STOP conditions and touch only listed files. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/offscreen.js extension/background.js test/background-mock.html scripts/harness.mjs`

## Status
- **Priority**: P1
- **Effort**: M
- **Risk**: MED/HIGH (capture cancellation and shared resource ownership)
- **Depends on**: plans/025-speed-policy-atomicity.md (execution serialization only; code is otherwise independent)
- **Category**: correctness / investigation
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers findings**: 11, 12

## Why this matters
An active offscreen chain can be reused under a new boost request without adopting the new request ID. Stops reject mismatched IDs, so the new reset can become unable to stop that chain. Natural stream-end messages have no request identity and the worker clears whichever boost currently owns the tab. Separately, stopping the last installed chain closes the shared AudioContext even while another tab's start is suspended acquiring it. Prove both sequences before fixing them; these are investigation-grade findings, not permission to redesign capture.

## Current state
- `extension/offscreen.js:21-64` tracks `starting` and `chains`. Reuse sends success with the incoming `reqId` but leaves `chain.reqId` unchanged.
- `offscreen.js:106-118` awaits AudioContext acquisition before installing a chain; `:143-151` sends a natural-end result without request identity.
- `offscreen.js:183-189` closes AudioContext when `chains` is empty without considering `starting`; `:197-218` rejects mismatched stop IDs and performs cleanup.
- `extension/background.js:990-1027` treats stream end as ending the tab's current boost without validating the originating request.
- Existing mock capture/race coverage is in `test/background-mock.html`; browser execution is driven by `scripts/harness.mjs`. Existing cancellation, timeout, navigation, multi-tab and restart assertions must remain green.
- Architecture invariant: one offscreen document and AudioContext, one capture chain per boosted tab; no pipeline at 100%; all audio stays local.

## Scope
- `extension/offscreen.js`
- `extension/background.js` only for request-scoped end-result handling
- `test/background-mock.html`, `scripts/harness.mjs`
- A focused offscreen fixture under `test/` only if the existing mock cannot hold AudioContext acquisition

**Out of scope**: popup, speed/adapters, capture permissions, gain/compressor behavior, audio-quality changes, generic lifecycle rewrites.

## Commands
| Purpose | Command | Expected |
|---|---|---|
| Static | `npm test` | all checks pass |
| Deterministic capture races | `npm run harness` | new request/end/context tests and all old capture cases pass |
| Real capture | `npm run verify-capture` | intended extension probe runs after plan 021; capture refusal is reported honestly |
| Browser integration | `npm run e2e:headed` | active boost and cancellation assertions pass where supported |

## Git workflow
On shared isolated branch/worktree `advisor/deep-2026-11-23`, make atomic commits such as `fix(boost): preserve request ownership across reused pipelines` and `fix(boost): account for pending audio-context starts`. No push or merge.

## Steps
1. **Pin request ownership failures.** Add a controlled reuse scenario: old request owns a live chain, new request reuses it, new reset arrives. Prove exactly one chain is stopped and no live capture remains untracked. Add old-end-after-new-start and prove the new boost/state/pipeline survive. The test must observe actual stop/end routing, not just stored gain.
2. **Transfer or reject ownership atomically.** Prefer the smallest coherent rule: a reused chain adopts the new live request ID before success is emitted, or concurrent start is rejected/reclassified without creating ambiguous ownership. Include `reqId` in natural-end notifications and ignore any end whose request is no longer current. Preserve stop-during-start, timeout and navigation behavior. Never let a stale end close a shared document needed by another tab.
   - **Verify**: `npm test`; targeted harness cases pass with no duplicate starts.
3. **Pin pending-context closure.** Hold one tab between capture and graph installation (for example inside a controllable `AudioContext.resume()`), reset the only installed chain on another tab, then release the held start. The pending start must either complete using a live context or cancel explicitly and clean its own tracks; it must not fail because an unrelated last-chain stop closed its acquired context.
4. **Include startup reservations in lifetime accounting.** Serialize context close against acquisition or reference-count live starts plus chains. Cancellation must release reservations and close only when neither exists. Avoid leaks when a start rejects, times out, or is superseded.
   - **Verify**: targeted two-tab context test plus existing stop/start/restart and idle-document tests pass.
5. **Run the complete verification battery.** Run `npm test`, `npm run harness`, `npm run e2e:headed`, and `npm run verify-capture` serially. Record environmental capture limitations rather than converting them to passes.

## Done criteria
- [ ] A reused chain cannot become unstoppable through the current request.
- [ ] Old natural-end events cannot clear or tear down newer boosts.
- [ ] Resetting another tab cannot close a context reserved by pending startup.
- [ ] Every cancellation/failure releases tracks, reservations and idle resources exactly once.
- [ ] All previous boost/navigation/restart tests and static checks pass.

## STOP conditions
- Correct request identity requires changing the public popup/offscreen message contract beyond adding/scoping internal IDs; report the minimal contract need.
- The browser fixture cannot represent capture faithfully enough to distinguish a product defect from mock behavior; stop with the trace.
- A fix would alter gain, navigation persistence, user-gesture or capture-permission semantics.
- Two revision attempts still leak or double-close resources; stop rather than adding timers/retries.

## Maintenance notes
Every future start, reuse, gain, stop, end and timeout path must name its request owner. Context teardown must count both pending starts and installed chains. Do not reintroduce boolean “any chain” lifetime checks that ignore startup reservations.
