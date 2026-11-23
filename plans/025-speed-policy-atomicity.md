# Plan 025: Make speed navigation, installation, and persistence atomic

> **Executor instructions**: Add the failing lifecycle/race tests first, then make the smallest coordinated background/manager change. Preserve R1–R7 and global-speed revision exceptions. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/background.js extension/lib/manager.js extension/lib/speed.js test/background-mock.html test/background-restart.html scripts/e2e.mjs test/speed-suite.html`
> Compare live code after plan 024; STOP on interface drift not covered below.

## Status
- **Priority**: P1
- **Effort**: L
- **Risk**: HIGH (policy revisions, navigation, persistence and manager installs interact)
- **Depends on**: plans/024-player-sync-clock.md
- **Category**: bug / tests / investigation
- **Planned at**: commit `6d3d44f`, 2026-11-23
- **Covers findings**: 8, 9, 10

## Why this matters
Three lifecycle gaps can restore an obsolete rate despite the revision model: global-only top-level navigation leaves the old revision current when frame records are empty; a delayed subframe install can assign an older revision directly to an existing manager; and concurrent override/revision writes can make persistent state disagree with the newer in-memory choice. These are stale-state problems, not new speed policy features. The result must be one ordered mutation history across navigation, commands, reports, storage and injection.

Finding 10 is investigation-grade: prove reversed write completion with a deterministic storage gate before choosing the serialization shape. Do not assert Chrome's completion order without a test.

## Current state
- `background.js:294-299` bumps a tab revision only when an override exists. `:1101-1114` clears frame records on top-level navigation but calls `clearOverride` only for a stale existing override. Global-only enforcement therefore retains the current revision.
- `background.js:816-820` rejects mismatched frame document IDs only when both records exist; `:823-845` stores an accepted rate against the new top-level document.
- `manager.js:58-64` accepts every re-injection and unconditionally writes `prior.expected`/`prior.rev`; its message path at `:330-338` does reject lower revisions.
- `background.js:329-345` executes subframe installs outside `queueSpeedSync` (`:358-369`), reading rate/rev before an asynchronous injection.
- `background.js:792-795` launches routes concurrently. `bumpTabRev` (`:153-157`) fire-and-forgets writes; page commands (`:854-870`) mutate and await independent `writeOverrides` calls before queued enforcement.
- `lib/speed.js:98-104` performs an unserialized `chrome.storage.session.set`.
- `test/background-mock.html:539-553` covers stale reports after navigation only with an override; `:1209-1237` deliberately models stale storage but verifies memory rather than final persisted ordering.
- Normative behavior: revision prevents superseded reports/applies; overrides are top-level-document-scoped; same-document transitions retain policy; global changes do **not** bump per-tab rev (`background.js:129-134`, `docs/RESEARCH.md:362-371`).

## Commands
| Purpose | Command | Expected |
|---|---|---|
| Static | `npm test` | all message/storage/injection contracts pass |
| Deterministic background | `npm run harness` | old plus global-only navigation, stale-install, and reversed-write cases pass |
| Real browser | `npm run e2e` | navigation/frame/native/reset matrix passes |
| Restart | real-worker coverage from plan 030 | final persisted state matches in-memory/applied state |

## Scope
**In scope**:
- `extension/background.js`
- `extension/lib/manager.js`
- `extension/lib/speed.js` only for snapshot/persistence semantics
- `test/background-mock.html`, `test/background-restart.html`, `test/mock-chrome.js`
- `scripts/e2e.mjs`, `test/speed-suite.html` for integration regressions

**Out of scope**:
- Popup/adapter changes (plans 022/023), YouTube stamp (024), boost, mutation scanning (028), documentation-only corrections (032).
- Changing global-speed revision semantics, adopting different native-rate rules, or adding persistent host profiles.

## Git workflow
Use separate atomic commits on `advisor/deep-2026-11-23`: `fix(speed): invalidate reports at each committed navigation`, `fix(speed): reject stale manager installations`, and `fix(speed): serialize policy persistence`. No push/merge.

## Steps
### 1. Invalidate every replaced top-level document exactly once
Add a regression with global speed active, no override, and a subframe report sent under the pre-navigation rev/document after a top-level commit. It must not create an override. A valid report from the replacement frame must still be accepted.

On every top-level committed navigation to a new document, invalidate prior-frame reports even when no override exists. Avoid double-increment when the same navigation also clears an override: separate revision invalidation from override deletion (for example, an internal option/helper with one clear owner). Same-document history/hash events must not bump; tab-removal semantics must remain unchanged. Preserve the persisted `speedRevs` contract and startup recovery.

**Verify**: new global-only stale-report test passes; existing override-navigation and same-document tests still pass; an exact-once rev assertion succeeds.

### 2. Reject stale existing-manager injection and order frame installs
In `installSpeedManager`'s existing-manager branch, ignore an incoming revision lower than `prior.rev`, returning the current expectation without applying. Keep equal/newer updates idempotent.

Route subframe installations through ordering compatible with `queueSpeedSync`, reading live policy at execution time. Preserve frame-scoped injection (do not regress to all-frame O(frames²) commits) and transient fallback behavior. The queue must not deadlock when fallback calls whole-tab sync; structure raw/queued helpers deliberately.

Add a held injection that was created with an old override/rev and resolves after a newer page command; prove it cannot roll back the manager. Include a same-rev global-change case to show queue ordering, not a new global rev, handles it.

**Verify**: `npm test`; targeted harness stale-install cases; existing subframe scope and rapid-global assertions remain green.

### 3. Serialize mutation-plus-persistence with immutable snapshots
First add a mock storage gate that snapshots arguments at the API boundary, holds the older `speedOverrides`/`speedRevs` write, lets a newer mutation complete, then releases the older one last. Assert final stored policy and revision, not just media rate.

Then serialize same-tab command/report/reset/navigation mutations through a small ordered mechanism that includes both in-memory mutation and persistence. Snapshot map/object inputs at the API boundary so later mutation cannot change an in-flight write. Await ordered revision persistence where it participates in restart truth; a latest-state write queue is acceptable only if final ordering is proven.

Keep actual fan-out/injection under `queueSpeedSync`, and do not nest that queue inside the same mutation queue in a way that deadlocks when handlers call each other. Preserve load-once caches and recovery from failed storage writes.

**Verify**: reversed-completion test ends with the newest override/rev in memory AND storage after restart/reload; rapid A→B→C choices and a reset cannot resurrect old values.

### 4. Run the full policy matrix
Run static checks, all mock pages and real Chrome serially. Include top/subframe navigation, same-URL reload, hash/pushState, native adoption, reset, stale install/report, rapid global/page commands and worker reconciliation.

**Verify**: all above gates pass. If plan 030 is not yet implemented, report real-worker coverage as pending rather than claiming the mock proves it.

## Test plan
- Exercise global-only navigation, stale frame installs, reversed storage completion and rapid mutation/reset sequences deterministically.
- Re-run the full existing policy matrix to catch revision, native-adoption and same-document regressions.

## Done criteria
- [ ] Global-only stale pre-navigation subframe report is rejected; replacement-frame report works.
- [ ] Each new top-level document invalidates exactly once; same-document events and global fan-out retain their declared rev behavior.
- [ ] Existing managers ignore lower-rev installations; delayed frame install cannot overwrite newer choices.
- [ ] Reversed storage completion leaves newest overrides/revisions durable; snapshot inputs cannot mutate in flight.
- [ ] Existing speed and frame suites, static contracts, and restart reconciliation remain green.
- [ ] No global-rev change, host persistence, popup, or boost behavior was introduced.

## STOP conditions
- The proposed queues recursively call themselves or delay forever; stop and report the actual chain rather than bypassing queue ownership.
- A deterministic test shows Chrome snapshots mutable arguments differently than assumed; document the observed boundary and adjust snapshots, not assertions.
- Preserving native adoption requires behavior contrary to R1–R7; report the conflict instead of adding a time-based suppression window.
- A fix requires changing public storage shapes or unrelated popup code; return for plan refinement.

## Maintenance notes
Every future policy mutation must name its queue/invalidation owner and persistence boundary. Never add global-speed rev bumps to fix ordering; the navigation invalidation added here is document-scoped. Plan 028 edits the same manager only for mutation scans and must preserve the new re-injection guard. Plan 032 updates the normative prose to match per-tab/global/navigation behavior.
