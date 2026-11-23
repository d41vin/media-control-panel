# Plan 036: Reap test browsers and delete temporary profiles reliably

> **Executor instructions**: Fix the measured Windows cleanup leak without weakening the existing failure-exit behavior or touching normal browser profiles. Prove removal with before/after directory sets. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- scripts/browser.mjs scripts/e2e.mjs scripts/harness.mjs scripts/youtube-check.mjs scripts/verify-capture.mjs scripts/screenshot.mjs`

## Status
- **Priority**: P1 operator storage issue
- **Effort**: S/M
- **Risk**: MED (process lifecycle and destructive cleanup must stay scoped)
- **Depends on**: plans/022-transport-reliability.md and 031-browser-tooling-portability.md (same script files; land immediately after 022)
- **Category**: DX / test tooling / resource cleanup
- **Planned at**: `6d3d44f`, 2026-11-23
- **Operator evidence**: 29 stale `mcp-*` profile directories held 2,380.19 MB and were manually removed; one recent 54.05 MB profile was conservatively retained

## Root cause and current state
Every browser rig creates a unique temporary profile with `mkdtempSync(join(tmpdir(), 'mcp-...-'))`. In the final blocks, for example `scripts/e2e.mjs:2644-2657`, each rig:
1. closes its WebSocket;
2. calls `browserProcess?.kill()` without awaiting process exit or necessarily reaping the browser tree;
3. immediately calls `rmSync(profile, {recursive:true, force:true})` and silently catches every error;
4. force-exits Node.

On Windows the browser can still hold profile files during that immediate deletion, so `rmSync` fails silently and leaves roughly 10–145 MB per run. The same pattern exists in harness, YouTube, capture and screenshot rigs. No source/test documents caused the storage bloat; the workspace itself was about 3.11 MB.

The fix must never recursively delete anything except the exact `mcp-*` directory created by that rig invocation, must not kill a browser it did not spawn, and must not hide persistent cleanup failure.

## Scope
- `scripts/browser.mjs` for a small shared shutdown/profile-cleanup helper if useful
- `scripts/e2e.mjs`, `scripts/harness.mjs`, `scripts/youtube-check.mjs`, `scripts/verify-capture.mjs`, `scripts/screenshot.mjs`
- A built-in Node cleanup regression script only if useful; no new dependency

**Out of scope**: production extension code, user/normal Chrome profiles, broad OS temp/cache deletion, transport assertions except expected plan 022 drift, new framework/process package, changing test results to hide cleanup failures.

## Commands
- `npm test` → all checks pass.
- For each affected rig, record its unique new `mcp-*` profile path and running process identity, run it to a real outcome, then assert that exact path no longer exists and no process retains `user-data-dir=<that path>`.
- Run harness and E2E twice consecutively → both runs complete, debug-port preflight remains satisfied, and no new profile remains.
- `npm run youtube-check`, `npm run verify-capture`, and `npm run shots` where supported → rig outcome remains honest and profile is removed. Screenshot output files may be regenerated only if identical/intended; revert unrelated media churn.
- Failure-path check: force a setup failure after profile creation, then require the same cleanup and original nonzero status.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `test(scripts): reap browsers and remove temporary profiles`. No push/merge.

## Steps
1. Capture baseline evidence with before/after `mcp-*` directory sets and process-path inspection. Do not delete active profiles or unrelated directories during the test.
2. Make shutdown ordered: use a graceful browser close through the existing browser-level CDP connection where available, close transport at the correct point, and await spawned-process exit with a bounded timeout. If graceful exit fails, terminate only the spawned browser/process tree using platform-appropriate built-ins. Do not call `process.exit` before cleanup completes.
3. Remove the exact created profile only after handles are released. A short bounded retry solely for transient Windows `EBUSY`/`EPERM`/`ENOTEMPTY` cases is acceptable; infinite sleeps are not. On persistent failure, print the path/error and set a truthful nonzero or clearly diagnostic outcome without masking the original test failure. Never silently catch all cleanup errors.
4. Consolidate the shared logic if that reduces five divergent copies without changing public product behavior. Preserve fixture-server shutdown and WebSocket handle release on every path. Ensure setup failure with `browserProcess === null` still removes the just-created profile.

## Done criteria
- [ ] Success and failure runs delete their own exact temporary profile after the browser has exited.
- [ ] Repeated harness/E2E runs leave no new `mcp-*` profiles and no stale child browser/debug port.
- [ ] Cleanup waits/retries are bounded, failures visible, and no unrelated process/profile can be targeted.
- [ ] Existing assertion results and exit statuses remain truthful; static and relevant browser suites pass.
- [ ] No production files or unrelated artifacts changed/deleted.

## STOP conditions
- A clean shutdown cannot be confirmed without killing unrelated Chrome processes; stop and report the process identity evidence.
- Cleanup would require recursively deleting a path not created by this invocation; this is forbidden.
- The only reliable fix requires a new dependency or broad process-manager rewrite; report the measured blocker.
- Plan 022's live diffs no longer match the expected final blocks; reconcile carefully or stop rather than overwriting transport work.

## Maintenance notes
Every future browser rig must use the shared ordered cleanup helper and test both success/failure paths. Silent `catch {}` around process/profile cleanup is not acceptable. Temporary profiles are disposable test artifacts; source fixtures, screenshots, docs and normal browser profiles are not.
