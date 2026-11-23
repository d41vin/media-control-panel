# Plan 034: Design an explicit opt-in per-host speed profile model

> **Executor instructions**: Deliver a design/state-machine spike only. Do not implement persistent host profiles or silently change reload/session behavior. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- docs/PLAN.md docs/DESIGN.md extension/background.js extension/lib/speed.js extension/popup.js`

## Status
- **Priority**: P3 / direction
- **Effort**: S/M design spike
- **Risk**: MED (privacy and precedence ambiguity if later implemented)
- **Depends on**: plans/025-speed-policy-atomicity.md for current policy terminology
- **Category**: product direction / design
- **Planned at**: `6d3d44f`, 2026-11-23

## Evidence and boundaries
`docs/PLAN.md:62-68,118-127` explicitly dropped permanent hostname preferences and left only a possible future **opt-in**. Current global speed is persistent, page overrides are session/document scoped (`lib/speed.js:68-105`), and native player choices may be adopted into the same override shape without provenance (`background.js:803-870`). A design could fill the gap for stable per-site habits, but automatic persistence would contradict reload-clears semantics and retain browsing-derived hostnames locally.

This is not unfinished v2.1 work and must not become a build-everything feature. Produce an evaluator-ready proposal that a maintainer can accept or reject without prototype code.

## Scope
- One new design note `docs/HOST-SPEED-PROFILE-SPIKE.md`
- Minimal state/precedence truth tables and optional non-product pseudocode inside that note
- Documentation cross-link from `docs/PLAN.md` optional deferrals only

**Out of scope**: extension/runtime/test changes, new storage keys in production, host data collection, UI implementation, migration, subframe/origin persistence, automatic adoption of native player rates.

## Required design questions
1. Enrollment: explicit per-host save action, default off, clear enrollment feedback, and an obvious forget/reset route.
2. Precedence: explicit current-document choice → explicitly saved host profile → global; define what reset-to-global means for each layer.
3. Provenance: distinguish explicit user profile choices from adopted website/native-player rates. Never automatically persist adopted rates.
4. Lifetime: full navigation, reload, same-document SPA/hash, tab reuse, browser/profile restarts, host redirects and deletion.
5. Host matching: exact hostname vs registrable domain/subdomains, ports, IP/localhost, internationalized names, embedded frames, `file:` and non-HTTP schemes. Prefer the narrowest understandable rule and state exclusions.
6. Privacy: exact local storage shape/retention, settings/storage UI disclosure, clear-all behavior, no sync/network, and threat tradeoffs of browsing-derived host history.
7. Interaction with plan 025 revisions, managed-tab fan-out, document IDs, service-worker restart and global changes.
8. UI model: where save/forget appears in the existing minimal popup/settings design without surprising session-only users.
9. Migration/rollout: no stored profiles means byte-for-byte current behavior; malformed/unknown stored values and versioned cleanup if eventually implemented.
10. Verification matrix: acceptance cases for every precedence/lifecycle/privacy rule and explicit non-goals.

## Steps
1. Write the recommended state/provenance model and precedence truth tables, including unchanged behavior when no profile is saved.
2. Resolve host matching, lifecycle, privacy/storage, UI and restart/revision interactions against the current normative speed design; record tradeoffs and non-goals.
3. Add the implementation-ready verification matrix and review the note for any accidental requirement to persist adopted native rates or current document overrides.

## Commands / verification
- Cross-check each proposed rule against current normative `docs/DESIGN.md` and `lib/speed.js`; no contradiction may be left implicit.
- Include truth tables for at least: unsaved host, saved host, explicit override, native rate adoption, global change, reset, reload, SPA, forget host, browser restart.
- `npm test` → unchanged source contracts still pass.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `docs: design opt-in host speed profiles`. No push/merge.

## Done criteria
- [ ] A standalone design note answers all ten question groups with concrete recommended choices and alternatives/tradeoffs.
- [ ] Default remains opt-in with unchanged behavior for users who never save a profile.
- [ ] Explicit overrides, native adoption, global changes, reset/forget and document lifecycle have unambiguous state transitions.
- [ ] Privacy/storage and verification matrices are implementation-ready, but no production feature was added.

## STOP conditions
- A useful design cannot preserve current session-only behavior by default; report the conflict instead of changing current semantics.
- The design requires broader browsing-history retention or host permissions than current product tradeoffs allow; narrow or reject it explicitly.
- The executor begins implementing runtime behavior; stop and revert that out-of-scope work in the isolated worktree.

## Maintenance notes
Any future implementation requires a separately vetted plan based on this design, with migration, storage, UI and real-worker tests. Do not persist the existing `speedOverrides` map or treat adopted native rates as saved host preferences.
