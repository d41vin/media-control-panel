# Plan 029: Make browser coverage explicit and deterministic

> **Executor instructions**: Preserve meaningful assertions while removing mock false positives, invisible reduced coverage, routine third-party media dependence, and avoidable readiness sleeps. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- test/background-mock.html scripts/e2e.mjs scripts/harness.mjs test/media-page.html`

## Status
- **Priority**: P2
- **Effort**: M/L
- **Risk**: MED (fixture fidelity can be accidentally weakened)
- **Depends on**: plans 021–028, 031, 033, 035, and 036 (run after the product/tooling changes whose assertions it executes)
- **Category**: tests / performance
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers findings**: 19, 20, 25, 26

## Why and current state
- `test/background-mock.html:327-355` waits for reset then calls `assert('popup reset clears the page override', true, '')`; the named assertion passes even if `until` timed out.
- `scripts/e2e.mjs:394-418,877-889,1987-1999` gates real audible-event/badge coverage, while `:2611-2614` prints only executed pass/fail totals. A reduced run can look equivalent to full coverage.
- `test/media-page.html:20-35` loads two remote MP4s, a remote MP3 and a YouTube iframe; E2E opens it twice at `e2e.mjs:223-225,399-404`. This introduces network/renderer variability into a local deterministic suite. Its multi-element and long/native-rate semantics are used and must not be deleted.
- Positive-readiness sleeps at `e2e.mjs:927-939,1255-1268,1805-1834,2043-2053` enforce avoidable delays. Do not remove negative-observation, settling, timer-deadline or race windows.

## Scope
- `test/background-mock.html`
- `scripts/e2e.mjs`, `scripts/harness.mjs` only for reporting/fixture selection
- New E2E-only local fixture/media generation under `test/` using repository built-ins
- `test/media-page.html` only to identify it as the manual/interoperability fixture; do not weaken it

**Out of scope**: product source, adapter-specific tests (022), worker-restart lifecycle (030), capture rig startup (021), blanket replacement of every sleep, generated binary churn without a reproducible source generator.

## Commands
- `npm test` → all checks pass.
- `npm run harness` → reset assertion really tests storage and all existing cases pass.
- `npm run e2e` / `npm run e2e:headed` → explicit PASS/FAIL/SKIP summary; local E2E fixtures satisfy all former semantics.
- Network observation through existing CDP instrumentation or request logging → routine local E2E does not require third-party media/YouTube requests.

## Git workflow
Use atomic commits on `advisor/deep-2026-11-23`: `test(mock): assert the actual reset outcome`, `test(e2e): report skipped audible coverage`, `test(e2e): use deterministic local media fixtures`, and `test(e2e): wait for readiness conditions`. No push/merge.

## Steps
1. Change the reset test to assert the actual storage predicate/bounded-wait result with diagnostic state on failure. Run the harness and demonstrate the assertion fails if its predicate is forced false during local development (do not commit the forced failure).
2. Add named `SKIP` recording and totals for genuine environment-only audible/badge/capture cases. Keep fallbacks labelled as fallbacks, never equivalent coverage. Do not skip failures that are always computable. Print reduced-coverage warnings beside the final summary and choose a nonzero exit only for actual failures; report which required release checks remain unexecuted.
3. Inventory every `media-page.html` E2E dependency before constructing a local fixture: element counts, primary selection, pause/play, long enough seeking, native adoption, multi-tab playback, live/unknown-duration behavior and nested/frame scenarios. Reproduce these semantics using local generated media/fixtures and change only E2E to use them. Keep the remote page for manual interoperability. Compare runtime and console/network failures before/after; stop if local media cannot preserve a behavior.
4. Replace identified positive sleeps with bounded `waitFor` predicates tied to the exact restored card/chip/popover/readout or completed initialized empty state. An initially empty DOM is not proof initialization completed. Leave deliberate absence/deadline/settling windows unchanged and document those kept.
5. Remove superseded test-only helpers, duplicate fixtures and temporary artifacts when repository-wide reference checks prove they are no longer used. The operator explicitly permits cleanup, but preserve intentional manual/interoperability fixtures (including remote media coverage), audit history and meaningful negative-path tests. Do not delete files merely because they are large or old; generated media must retain a reproducible source if still used.

## Done criteria
- [ ] No unconditional reset assertion remains; failure detail identifies storage state.
- [ ] Final E2E output enumerates named skips and distinguishes reduced from full coverage.
- [ ] Routine E2E has no required third-party media/player dependency and retains all semantic assertions.
- [ ] Listed positive-readiness waits are condition-based; negative/time-window tests remain honest.
- [ ] Any removed test artifact is proven unreferenced and superseded; useful manual/interoperability and historical material remains.
- [ ] Static, harness, headless and headed suites pass or explicitly name environmental skips.

## STOP conditions
- A local fixture would require a new dependency/build step or weaken a meaningful assertion; report the exact unmet semantic instead.
- Audibility gating hides a product failure rather than an environment limitation; record FAIL, not SKIP.
- A readiness predicate is transiently true before actual state settles; stop and add a truthful readiness signal rather than guessing with another sleep.
- Fixture changes spill into product code or another plan's scoped transport/speed test implementation without coordination.

## Maintenance notes
Every future conditional test must appear in summary accounting. New E2E media should default to local fixtures; real-site checks live in `youtube-check` or manual interoperability runs. New waits need explicit positive conditions or an explanatory comment for intentional negative windows.
