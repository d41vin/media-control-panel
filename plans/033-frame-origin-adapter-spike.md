# Plan 033: Prototype adapters selected from the actual media frame origin

> **Executor instructions**: This is a bounded design/prototype spike, not a broad adapter expansion. Establish embedded YouTube feasibility before changing the production contract. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- extension/popup.js extension/background.js extension/lib/page.js extension/lib/adapters.js`

## Status
- **Priority**: P3 / direction
- **Effort**: M spike; production completion only if gates pass
- **Risk**: MED (frame identity, capability ownership, speed/player state)
- **Depends on**: plans/022-transport-reliability.md, 023-popup-read-order-and-primary-media.md, 025-speed-policy-atomicity.md
- **Category**: product direction / prototype
- **Planned at**: `6d3d44f`, 2026-11-23
- **Direction evidence**: adapter selection uses top-level `tab.url`; media probing/control is already frame-aware; YouTube embed is an intentional supported surface

## Why this matters
`extension/popup.js:1012-1017` chooses `adapterFor(tab.url)`, so a YouTube iframe embedded on a non-YouTube site is discovered and generally controllable as media but cannot use YouTube transport or MAIN-world synchronization. `background.js:436-443` similarly top-level-selects the player adapter. Existing frame targeting provides a possible narrow improvement without adding a new site integration. Current live embedded-selector/private-player availability is unproven.

## Spike gates
1. Build/use one local cross-origin fixture hosting a real YouTube embed only when network/consent permits; also provide a deterministic local frame-origin fixture for logic tests. Do not require third-party media in routine E2E (plan 029).
2. Inspect actual injected frame URL/origin metadata available through probe results and Chrome frame APIs. Do not trust page-supplied URL strings for security decisions.
3. Verify whether the embedded build exposes the same eligible previous/next controls and feature-detected player APIs. If absent/blocked, record negative feasibility and preserve truthful disabled controls.
4. Define ownership: top-level document retains speed override policy; adapter capability/action belongs to the actual primary/capability frame; unrelated frames must not inherit the top-level adapter.

## Scope
- `extension/popup.js`, `extension/lib/page.js`, `extension/background.js`, `extension/lib/adapters.js` only if feasibility passes
- Focused local fixtures/tests under `test/`, `scripts/e2e.mjs`, `scripts/harness.mjs`
- A concise spike outcome section in `docs/RESEARCH.md` or a new short design note under `docs/`

**Out of scope**: arbitrary cross-origin adapter guessing, new hosts/APIs, per-frame speed override storage, broad selector heuristics, making live embeds a required offline test.

## Commands
- `npm test`, `npm run harness`, `npm run e2e` → frame selection and all previous behavior pass if implemented.
- Deterministic fixture → non-YouTube top frame + YouTube-origin media frame selects YouTube only in that frame; unrelated frames cannot execute it.
- Live embed check, if reachable → named observed capabilities/results, not inferred pass.

## Git workflow
Atomic commit(s) on `advisor/deep-2026-11-23`: `feat(adapters): select embedded players by frame origin` only for a validated implementation, otherwise `docs: record embedded-adapter spike outcome`. No push/merge.

## Steps
1. Run feasibility gates and document evidence before product edits.
2. If supported, propagate trusted frame URL/origin separately from media/play state. Choose adapter per capability frame, reusing plan 022's frame-bound execution and plan 023's generation checks. Route background player synchronization only to matching eligible frames, never every frame with a top-level YouTube adapter.
3. Add positive and adversarial tests: embedded YouTube, top-level YouTube with unrelated embed, changed/navigated frame, capability outside primary media, and missing private API. Verify speed override ownership remains top-level.
4. If gates fail, leave runtime unchanged and document why plus the smallest missing browser/product capability. A negative spike is a completed direction investigation, not a failure to force a feature.

## Done criteria
- [ ] Trusted frame-origin feasibility and live availability are explicitly recorded.
- [ ] Either a narrow tested implementation lands or runtime remains unchanged with a justified negative outcome.
- [ ] No top-level adapter leakage, duplicate cross-frame click, or per-frame speed policy is introduced.
- [ ] Offline deterministic tests and static/harness/E2E checks pass; live limits are named.

## STOP conditions
- Frame URL/origin cannot be obtained from trusted metadata; do not use untrusted page-provided origin for privileged adapter selection.
- Embedded controls/private APIs require undocumented new hacks or broad selectors; stop with evidence.
- Correct behavior requires changing document-scoped speed overrides or other settled semantics.
- Routine tests would become network-dependent.

## Maintenance notes
Keep adapter choice, capability eligibility and speed-policy ownership as separate decisions. Any future frame-origin integration must reuse frame-bound action and read-generation guarantees rather than adding another parallel targeting path.
