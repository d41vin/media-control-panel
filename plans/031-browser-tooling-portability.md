# Plan 031: Harden browser discovery, port ownership, and Node prerequisites

> **Executor instructions**: Reuse existing helpers, keep the repository dependency-free, and preserve Chrome-primary/Edge-optional selection. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- scripts/browser.mjs scripts/e2e.mjs scripts/harness.mjs scripts/verify-capture.mjs scripts/youtube-check.mjs scripts/screenshot.mjs package.json README.md`

## Status
- **Priority**: P2
- **Effort**: S/M
- **Risk**: LOW/MED (changing executable and endpoint selection)
- **Depends on**: plans/021-browser-rig-startup-recovery.md
- **Category**: DX / tooling
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers findings**: 22, 23, 24

## Current state
- `scripts/e2e.mjs:129-134` and harness already reject occupied fixed CDP ports. `verify-capture.mjs:136-151` and `youtube-check.mjs:162-178` use 9233 and `screenshot.mjs:127-138` uses 9228 without equivalent preflight, so a leftover browser can be mistaken for the new run. During plan 021 review, `youtube-check` reported a different extension ID from the isolated worktree's E2E/capture runs and timed out querying a YouTube tab even though the page origin/video/player were healthy; stale attachment is a tooling hypothesis to eliminate, not a proven product cause.
- `scripts/browser.mjs:19-40` checks only two system-level Windows paths per browser. Per-user/custom Chrome installs silently fall back to Edge or fail when Chrome is forced; there is no executable override.
- Browser rigs construct global `WebSocket` (`e2e.mjs:178`, `harness.mjs:177`, `verify-capture.mjs:141`, `screenshot.mjs:132`, `youtube-check.mjs:167`), and E2E labels its CDP implementation Node 22+. `package.json` and README prerequisites do not declare this.

## Scope
- `scripts/browser.mjs`
- `scripts/verify-capture.mjs`, `scripts/youtube-check.mjs`, `scripts/screenshot.mjs`; shared helper extraction may touch `e2e.mjs`/`harness.mjs` only to avoid divergent copies
- `package.json`, README Node/browser prerequisite section

**Out of scope**: runtime extension code, dynamic-port rewrite, new npm dependencies, switching default browser, generic lint/format/CI tooling, broad CDP abstraction changes.

## Commands
- `node --version` → 22+ in supported environment.
- `npm test` → all checks pass.
- Occupied-port negative case using a local temporary listener → every affected rig exits before browser spawn with its port named.
- Browser discovery unit-level checks with injected/env candidates (do not hide real system browsers) → explicit path wins, per-user Chrome is recognized, Edge fallback unchanged.
- `npm run harness`, `npm run e2e`, `npm run youtube-check`, `npm run verify-capture` → supported rigs run or give named environment failures.

## Git workflow
Atomic commits on `advisor/deep-2026-11-23`: `test(scripts): reject stale CDP endpoints`, `test(browser): support explicit and per-user Chrome paths`, and `chore(package): declare the browser-rig Node floor`. No push/merge.

## Steps
1. Extract/reuse one read-only occupied-port preflight with the existing E2E semantics. Run it before spawning capture, YouTube and screenshot browsers; preserve the last connection error and never attach to an existing endpoint. Close any temporary test listener after its check. Also retain the ID returned by `ensureExtension` in `youtube-check` and select its exact worker URL, matching plan 021's E2E/capture behavior; rerun the YouTube diagnostic to distinguish stale tooling state from any remaining live-site issue.
2. Add a documented executable-path override (for example `MCP_BROWSER_PATH`) that takes precedence within the `MCP_BROWSER=chrome|edge` family; reject a mismatch clearly. Add standard per-user Windows Chrome/Edge locations using environment-derived paths without reading unrelated user files. Preserve current system candidates/order and default autodetection. Validate explicit path existence early with an actionable message.
3. Add `"engines": { "node": ">=22" }` to `package.json` and a concise Node 22+ prerequisite beside browser test commands in README. Prefer an early explicit runtime check in shared browser tooling if older Node otherwise fails after launching processes. Do not add a lockfile or runtime dependency.

## Done criteria
- [ ] All fixed-port rigs reject occupied endpoints before attaching/spawning with actionable errors; YouTube worker selection also matches the exact loaded extension ID.
- [ ] Explicit executable override and per-user Windows Chrome discovery work without changing default selection.
- [ ] Node 22+ requirement is declared/documented and older runtimes fail before browser/server side effects where practical.
- [ ] Static/mock/browser suites retain prior behavior; no dependencies added.

## STOP conditions
- Port checks introduce a time-of-check race that results in attaching to a stale browser; ensure spawned endpoint identity is still validated, otherwise report rather than claiming collision safety.
- Explicit path selection would silently test the opposite browser family; reject it.
- Testing per-user paths requires accessing files outside the repo beyond existence checks; use mocked path-discovery inputs instead.
- A helper extraction changes existing E2E/harness lifecycle semantics; stop and keep a smaller scoped guard.

## Maintenance notes
Every new fixed-port rig must call the shared preflight. Browser selection remains `MCP_BROWSER`, executable location remains the explicit path override. Keep Node engine/docs and any global-WebSocket use in sync.
