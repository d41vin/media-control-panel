# Plan 021: Restore diagnostic, reproducible browser-rig startup

> **Executor instructions**: Follow the steps in order, run each verification gate, honor every STOP condition, and do not modify out-of-scope files. The reviewer maintains `plans/README.md`; do not update it yourself.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- scripts/e2e.mjs scripts/verify-capture.mjs scripts/youtube-check.mjs`
> If these files changed, compare the excerpts below with live code. STOP on a semantic mismatch.

## Status
- **Priority**: P1 — verification baseline; later plans depend on it
- **Effort**: M
- **Risk**: MED (the E2E storage failure is localized, but its root cause is not yet proven)
- **Depends on**: none
- **Category**: tests / dx / investigation
- **Planned at**: commit `6d3d44f`, 2026-11-23
- **Covers findings**: 16, 17, 18

## Why this matters
The current Chrome 157 baseline never reaches most browser assertions. `npm run e2e` fails in both headless and headed mode at the first `chrome.storage.session.get('recent')` seed; `npm run verify-capture` omits the required Chrome `Extensions.loadUnpacked` call and can select an unrelated `/background.js` worker; `npm run youtube-check` hides which prerequisite timed out. Later product fixes cannot be judged until these entry points provide honest evidence.

This plan separates rig defects from product defects. Do not change extension behavior merely to make a rig pass.

## Current state
- `scripts/e2e.mjs:77-86` wraps evaluation errors without the expression or stage; `:269-275` evaluates a Promise-returning storage seed with `awaitPromise=false`.
- `scripts/e2e.mjs:255-275` queries the media tab, gates audibility, then fails at the first seed. Chrome 157.0.8103.79 reproducibly reports `TypeError: Cannot read properties of undefined (reading 'session')` in both modes.
- `scripts/browser.mjs:84-89` already provides `ensureExtension(send, extPath)`, returning Chrome's unpacked extension ID and returning `null` for Edge.
- `scripts/verify-capture.mjs:141-163` constructs CDP, searches any worker ending `/background.js`, and then assumes `chrome.tabs.query(...)[0].id`; unlike E2E, it never calls `ensureExtension`.
- `scripts/youtube-check.mjs:87-99` discards polling errors. `:239-247` performs both popup-row waits before an empty `try`, so the diagnostic `catch` is unreachable.
- Repository convention: dependency-free ES modules, Node built-ins only, isolated temporary browser profiles, no build step. Browser helpers use `Target.attachToTarget(..., {flatten:true})` and `Runtime.evaluate`.

## Commands
| Purpose | Command | Expected on success |
|---|---|---|
| Static contracts | `npm test` | exit 0, `all checks passed` |
| Mock baseline | `npm run harness` | exit 0; all mock pages pass |
| E2E diagnosis | `npm run e2e` | gets past the first storage seed and emits stage-labelled diagnostics/results |
| Headed parity | `npm run e2e:headed` | same storage-seed stage succeeds |
| Capture probe | `npm run verify-capture` | intended extension loads; probe reports capture outcomes or named setup failure |
| Real-site diagnosis | `npm run youtube-check` | every failed prerequisite is named with last observed error/state |

The current environment has Node 24 and Chrome 157. Other plans may legitimately leave product assertions red until their fixes land; this plan's startup gate is reaching and reporting those assertions, not hiding them.

## Scope
**In scope**:
- `scripts/e2e.mjs`
- `scripts/verify-capture.mjs`
- `scripts/youtube-check.mjs`

**Out of scope**:
- `extension/**` — if evidence shows a real extension defect, STOP and report it for a refined plan.
- `scripts/browser.mjs`, `serve.mjs`, fixtures, screenshots, release docs/counts.
- Broad CDP abstraction rewrites, timeout inflation, retry loops, or weakening assertions.

## Git workflow
Continue the shared isolated branch `advisor/deep-2026-11-23`. Use atomic Conventional Commits such as `test(e2e): diagnose and await startup storage writes`, `test(capture): load the intended Chrome extension`, and `test(youtube): name failed setup prerequisites`. Do not push or merge.

## Steps
### 1. Make E2E evaluation failures actionable and Promise-safe
Extend `evalIn` (or add a named wrapper) so errors include a short stage name and a bounded expression excerpt. Do not dump tabs, URLs, or storage contents indiscriminately. Set `awaitPromise:true` for Promise-returning storage mutations beginning with `seedRecent` and the mutations at current lines 958, 962, 2012, and 2013; audit other calls of the same form rather than changing read-only expressions blindly.

Immediately before the first seed, capture minimal diagnostics: `typeof chrome`, `typeof chrome?.storage`, `typeof chrome?.storage?.session`, `chrome.runtime?.id`, and the selected worker URL. Ensure the worker selected actually matches the ID returned by `ensureExtension`; retain that returned ID rather than trusting any `.endsWith('/background.js')` target.

**Verify**: `npm test` → exit 0. `npm run e2e` → the first failure, if any, names its exact stage/expression and namespace state.

### 2. Diagnose and repair the storage-context blocker from evidence
Run E2E and compare the worker ID, evaluation context, and `chrome.storage` availability before the seed with the already-running background module. Check whether the worker was suspended/replaced, whether a stale CDP session is being used, or whether the selected target is not the intended extension. Re-acquire a real current worker/session only if that is the observed cause. Preserve the storage permission and current product startup behavior.

Also perform one normal unpacked-extension/browser check if runtime evidence remains ambiguous. A missing namespace only in the CDP evaluation context is a rig issue; a missing namespace in a manually loaded extension is a product/browser compatibility issue.

**Verify**: both `npm run e2e` and `npm run e2e:headed` complete the recent-list seed and proceed to popup/assertion execution with a partial/final summary. If later assertions fail, their names must be visible; do not weaken or delete them.

### 3. Load and identify the intended extension in `verify-capture`
After constructing `Cdp` and before worker discovery, call:
```js
const loadedId = await ensureExtension((method, params) => cdp.send(method, params), EXT);
```
On Chrome, select the service worker whose `chrome-extension://<loadedId>/background.js` URL matches; on Edge, use the discovered extension URL as today. Add named setup stages and target diagnostics on worker timeout. Validate tab-query results before reading `[0].id`, throwing a labelled error instead.

**Verify**: `npm run verify-capture` loads the intended extension and reports its raw capture observations. A browser capture refusal remains an allowed recorded outcome; a missing worker, wrong extension, or unlabelled tab dereference is not.

### 4. Restore YouTube prerequisite diagnostics
Give each `waitFor` a stage name and retain the last thrown/evaluated value. On timeout, report bounded non-sensitive state appropriate to that stage: current document title/URL origin, video presence/paused/readyState/error, and player-API availability. Move both popup-row attempts into the existing diagnostic `try/catch`; remove the empty `try`. Keep diagnostics best-effort so a secondary evaluation error cannot hide the original.

Do not simply lengthen timeouts or treat a consent/network failure as a product pass.

**Verify**: `npm run youtube-check` either performs its assertions or exits with a named prerequisite, last error, and relevant observed state.

## Test plan
- Negative-path proof: temporarily use an invalid stage only during local development (do not commit it) and confirm E2E/YouTube diagnostics identify it.
- Verify an un-awaited seed cannot allow the subsequent popup open to race the storage write.
- Re-run `npm test` and `npm run harness` to prove no shared contract/mock breakage.
- Record which later product/browser assertions remain red for their owning plans; never convert them to silent notes.

## Done criteria
- [ ] E2E passes the first storage seed in headless and headed Chrome and reports evaluated assertions with stage-labelled failures.
- [ ] Promise-returning storage mutations in the audited setup/cleanup paths are awaited.
- [ ] Chrome worker selection is tied to the intended unpacked extension ID in E2E and capture.
- [ ] `verify-capture` reaches and reports its probe outcomes or a named environment refusal.
- [ ] YouTube timeouts are named and diagnostic, including popup-row failures.
- [ ] `npm test` and `npm run harness` pass; no extension source or out-of-scope file changed.

## STOP conditions
- The evidence implicates `extension/**` rather than the rig; report the exact reproduction instead of editing product code here.
- Fixing startup would require suppressing assertions, accepting an unrelated extension, or bypassing Chrome's capture/security rules.
- Two focused attempts leave `chrome.storage` root cause ambiguous; return collected diagnostics so the advisor can refine this plan.
- Live files no longer match the above structure or a fix requires an out-of-scope shared abstraction.

## Maintenance notes
Keep stage labels and the last exception when adding future waits. Re-acquire extension targets after actual worker lifecycle events rather than caching stale session IDs. Later plans 030/031 add real-worker lifecycle coverage, port guards, and startup performance work on this stabilized baseline; plan 032 records final counts/results only after product fixes are complete.
