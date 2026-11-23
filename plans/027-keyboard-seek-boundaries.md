# Plan 027: Apply the same seek boundaries to keyboard and slider controls

> **Executor instructions**: Add live/loading keyboard regressions and make the smallest guard change. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/popup.js extension/lib/page.js test/popup-mock.html scripts/harness.mjs scripts/e2e.mjs`

## Status
- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: plans/023-popup-read-order-and-primary-media.md (same popup control paths)
- **Category**: correctness / tests
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers finding**: 13

## Why and current state
`extension/popup.js:1822-1828` handles Left/Right on a focused card whenever a probe exists, bypassing disabled seek controls. `extension/lib/page.js:341-373` (`pageSeekBy`) refuses only `duration === Infinity`; unlike `pageSeekTo` at `:328-338`, its finite-duration handling and keyboard path do not consistently represent metadata-unloaded/unseekable media. Align behavior without changing normal finite seeking.

The injected function must remain self-contained because Chrome serializes it. Follow existing `{acted:false}` outcomes and nested-open-shadow-root collection; do not import helpers into injected code.

## Scope
- `extension/popup.js` keyboard guard only
- `extension/lib/page.js` `pageSeekBy` and the matching unknown-duration guard in `pageSeekTo`; static mirrored helpers only if `npm test` requires synchronized copies
- `test/popup-mock.html`, `scripts/harness.mjs`, `scripts/e2e.mjs`

**Reviewer amendment (2026-11-23)**: the baseline STOP exposed `pageSeekTo`'s permissive NaN/unknown-duration path. `docs/DESIGN.md:451-452` is normative: unknown duration keeps a visible but truthfully disabled seek bar. Use that existing UI policy everywhere: UI, keyboard, `pageSeekBy`, and `pageSeekTo` all refuse unknown/unloaded duration without mutation. Ordinary finite seeking and LIVE behavior stay unchanged; this is not a new seek policy.

**Out of scope**: primary-media ordering (plan 023), transport, seek increments/UI redesign, live-stream policy changes, background/offscreen code.

## Verification
- `npm test` → all checks pass.
- `npm run harness` → finite ±10 s seeks still work; LIVE and metadata-unloaded keyboard seeks are refused without throwing.
- `npm run e2e` → slider and keyboard disabled-state parity passes; existing seek tests remain green.

## Git workflow
One commit on `advisor/deep-2026-11-23`: `fix(popup): honor seek boundaries for keyboard shortcuts`. No push/merge.

## Steps
1. Add focused-card ArrowLeft/ArrowRight tests for `Infinity`, unknown/unloaded metadata, ordinary finite media, and the slider-focus exception. Assert no `currentTime` mutation or successful `{acted:true}` for refused cases.
2. Make `pageSeekBy` use the same availability/duration rules as the existing seek UI and `pageSeekTo`; catch invalid native writes and return `{acted:false}`. In the keyboard handler, do not dispatch when the current resolved primary media is not seekable. Preserve the old target and command behavior for valid finite media.
   - **Verify after implementation**: `npm test`, then `npm run harness`.
3. Add/retain one real-Chrome parity assertion and run `npm run e2e`. Do not silently skip a runnable case.

## Done criteria
- [ ] Keyboard seeking cannot bypass LIVE/unavailable seek state.
- [ ] Unknown metadata causes a truthful refused action, not an exception or negative time.
- [ ] Finite seeking and slider-owned arrow keys behave exactly as before.
- [ ] Static, harness and real-browser checks pass.

## STOP conditions
- The existing UI and `pageSeekTo` disagree on the intended unknown-duration policy; report the conflict instead of choosing a new policy.
- A correct guard needs plan 023's new primary identity before it exists; complete the dependency or report the minimal interface required.
- A change outside the listed files becomes necessary.

## Maintenance notes
Any future seek entry point (commands, buttons, keyboard) must share the same seekability decision. Keep the injected collection copies synchronized and retain both finite and non-finite regression cases.
