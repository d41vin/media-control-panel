# Plan 028: Restore mutation-scoped media discovery

> **Executor instructions**: Add scan-scope assertions before editing the manager. Preserve nested-shadow-root and prune behavior. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/lib/manager.js test/speed-suite.html scripts/e2e.mjs scripts/check.mjs`

## Status
- **Priority**: P2
- **Effort**: S
- **Risk**: MED (speed manager discovery semantics)
- **Depends on**: plans/025-speed-policy-atomicity.md (same manager file)
- **Category**: performance / correctness tests
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers finding**: 14

## Why and current state
`extension/lib/manager.js:286-327` intends to scan inserted subtrees, but its mutation handler queues `addedNode.getRootNode()`. For normal connected light-DOM additions that is `document`, so continuous insertion still produces full-document `querySelectorAll('video, audio')` and `querySelectorAll('*')` walks about every 200 ms per managed frame. This regresses completed plan 012 rather than proposing a new micro-optimization.

The manager is serialized by `executeScript`; no imports/module references are permitted. Initial full-document discovery must remain. New media, a root that is itself audio/video, nested open shadow roots, direct insertion into an existing shadow root, detached-node pruning, speed adoption and disconnect all must keep working.

## Scope
- `extension/lib/manager.js` mutation queue/scan functions and narrowly scoped registration of the existing observer on discovered open roots; preserve plan 025 re-injection guard
- `test/speed-suite.html`, `scripts/e2e.mjs` for focused discovery/performance regression
- `scripts/check.mjs` only if an existing contract must recognize the changed local structure

**Reviewer amendment (2026-11-23)**: the executor confirmed that observing only `document.documentElement` cannot deliver mutations made exclusively inside an existing shadow root. Permit the SAME existing MutationObserver to observe each discovered open root, registered once during initial/subtree discovery and disconnected through the existing teardown/pruning lifecycle. This is part of scoped media discovery, not a second observer/polling system or a change to plan 023's collection identity. Keep registrations bounded when roots detach and preserve nested-root behavior.

**Out of scope**: speed policy/revisions, adapters, popup, broad observer redesign, new polling, closed-shadow-root support.

## Verification
- `npm test` → serialization and mirrored-copy checks pass.
- `npm run harness` → all speed/manager cases pass.
- Focused fixture instrumentation → an ordinary small insertion never scans the containing document; all new media still attach.
- `npm run e2e` → existing nested-root/dynamic-media/global-speed assertions pass.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `perf(media): scan inserted subtrees instead of documents`. No push/merge.

## Steps
1. Instrument root identities/query calls in the speed fixture. Add cases for an inserted wrapper containing media, an inserted media element itself, nested open roots, insertion directly into an existing open root, and detached replacement. Prove ordinary insertion does not enqueue `document`, and prove all media are managed.
2. Queue the added elements themselves, plus the appropriate open root for direct shadow-root insertion. Scope existing media/nested-root collection to those nodes. Explicitly attach a root that is itself media because `querySelectorAll` excludes its receiver. Keep the initial `scan(null)` full-document walk and current debounce/pruning.
   - **Verify**: `npm test`; focused fixture assertions pass without increasing observer frequency.
3. Run `npm run harness` and `npm run e2e`; inspect for duplicate listeners/managers and verify policy lift disconnects newly discovered media.

## Done criteria
- [ ] Light-DOM insertions scan only affected subtrees, never their whole containing document.
- [ ] Direct media, nested media and open-shadow-root additions are all attached exactly once.
- [ ] Detached pruning and the one initial full scan remain intact.
- [ ] No new timer/poll and no speed-policy behavior change; all suites pass.

## STOP conditions
- Distinct frame/root behavior cannot be represented without changing the public injected-function signature; report instead of adding module dependencies.
- The instrumentation shows a pre-existing test relies on full-document scans to discover unrelated media; fix the test expectation only if product semantics remain explicit, otherwise stop.
- Fix drifts into plan 025 revision/install code or plan 023 nested identity work.

## Maintenance notes
Do not use `getRootNode()` as a substitute for the inserted subtree in ordinary light DOM. Any future collector change must test both “root is media” and nested open roots, and retain the no-full-document scan assertion.
