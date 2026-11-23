# Plan 032: Reconcile final documentation with behavior and executed verification

> **Executor instructions**: Make documentation/comment-only changes except for recorded test metadata generated from actual commands. Do not copy historical green claims into the new release state. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- README.md REVIEW-STATUS.txt docs/DESIGN.md docs/PLAN.md docs/RESEARCH.md docs/CHECKLIST.md extension/background.js extension/lib/manager.js`

## Status
- **Priority**: P2, last
- **Effort**: S/M
- **Risk**: LOW
- **Depends on**: plans 030, 031, 033, 034, 035, and 036 (transitively, all other plans 021–036); execute last
- **Category**: documentation
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers finding**: 27 and final verification accounting

## Required corrections
1. **Revision policy**: `docs/DESIGN.md:34-43`, `extension/background.js:121-135`, and `extension/lib/manager.js:11-15` must describe per-tab revisions. Override set/clear and new-document invalidation advance them; ordinary global-speed fan-out deliberately does not, preserving native choices during queued applies. Include plan 025's exact final navigation semantics.
2. **Image-request privacy**: README's “page's own hosts” wording is too narrow. `page.js` accepts page-provided mediaSession artwork and `popup.js` loads HTTP(S)/data artwork/favicons without same-origin checks. Disclose page-chosen/cross-origin image hosts while keeping local audio processing a separate truthful claim. Do not silently change the deliberate product tradeoff.
3. **YouTube automated coverage**: README and current RESEARCH summary claim volume-indicator behavior that `scripts/youtube-check.mjs` does not assert. Describe only actual mute/player-state/rate checks unless this run added explicit volume assertions. Keep speed-menu/volume-indicator synchronization manual where appropriate.
4. **Boost manual check 59c**: split reset/stop cancellation from navigation persistence. Navigation during pending startup must not cancel; reset/stop must clean up. Remove the stale navigation-cancellation comment near `background.js:560-564` and retain the correct prepare-consumer-before-stream-ID order. Correct `docs/PLAN.md:51-53` to popup request → worker ensures offscreen consumer → worker obtains stream ID → offscreen graph.
5. **Activity boundaries**: README “Why it's light” must say active-policy managers are installed across every open injectable tab plus previously managed tabs, not only media tabs. The popup pings paused media while its volume popover is open.
6. **Harness accounting**: distinguish 88 background assertions + 12 restart/cold-race assertions = 100 total, then update counts only from final executed output. Do not retain the old “100+12” wording if current output contradicts it.
7. **Verification metadata**: replace stale “last verified” fields with the actual browser executable/version, date (2026-11-23 or actual final run date), command results, assertion totals, and explicit SKIP/unexecuted real-site/capture/Edge/manual coverage. Historical dated research may remain as history with a current-state pointer; do not rewrite old observations as if newly reproduced.
8. **Manual checklist**: add previous/next checks that require a real track identity change and truthful disabled states, not just a click. Include Spotify/SoundCloud as manual/unverified unless automated live checks genuinely ran. Keep real capture grant, audibility and audio-quality checks manual where tooling cannot assert them.

## Scope
- `README.md`, `REVIEW-STATUS.txt`
- `docs/DESIGN.md`, `docs/PLAN.md`, `docs/RESEARCH.md`, `docs/CHECKLIST.md`
- `extension/background.js` and `extension/lib/manager.js` comments only; preserve runtime bytes outside comments

**Out of scope**: feature/version changes, screenshots/media regeneration, historical plan-body rewrites, plans/README.md (reviewer owns it), claiming unrun suites pass.

## Verification
- `npm test` → static checks still pass after comment edits.
- Compare every corrected assertion with current source/test code.
- Run `npm run harness`, `npm run e2e`, `npm run e2e:headed`, `npm run youtube-check`, and `npm run verify-capture` serially where supported; copy only observed results and environment details.
- Search docs for stale phrases: `100+12`, `page's own hosts`, global revision-on-every-mutation, navigation-cancels-start, and automated YouTube volume-indicator claims; each must be corrected or clearly historical.

## Git workflow
One or two atomic commits on `advisor/deep-2026-11-23`: `docs: align behavior and privacy claims with implementation` and `docs: record final verification results`. No push/merge.

## Steps
1. Reconcile normative behavior/comments/privacy/manual instructions against final code.
2. Run final verification and record exact evidence, including named failures or skips. If an intended release gate remains red, do not mark it green or say everything is verified; report it to the reviewer.
3. Cross-check totals with summary output and ensure documentation does not conflate mock and real-browser coverage.

## Done criteria
- [ ] All eight correction groups match the final implementation and actual command evidence.
- [ ] No stale green release claim or ambiguous full-coverage count remains.
- [ ] Historical notes are explicitly historical; manual/network/browser limits are visible.
- [ ] Only docs/comments changed and `npm test` passes.

## STOP conditions
- A documentation statement cannot be made true because a product/test plan remains BLOCKED; report the blocker rather than documenting desired behavior as current.
- A required runtime edit is discovered; make no code change and return the discrepancy.
- Final browser results were not obtainable; record them as unexecuted/failing and notify reviewer rather than fabricating totals.

## Maintenance notes
Future release claims must cite a current executed command/browser/date and list skipped/manual coverage separately. DESIGN.md is normative: policy changes require updating it in the same change, not a later documentation-only approximation.
