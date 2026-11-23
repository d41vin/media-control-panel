# Plan 035: Restrict the local fixture server to loopback hosts and fixture files

> **Executor instructions**: Preserve all documented fixture/extension imports while rejecting unexpected Host values and repository-private paths. Add built-in regression tests. The reviewer maintains `plans/README.md`.
>
> **Drift check**: `git diff --stat 6d3d44f..HEAD -- serve.mjs scripts/check.mjs package.json README.md test/ extension/`

## Status
- **Priority**: P2 security hardening
- **Effort**: S
- **Risk**: MED (over-restriction can break every browser rig)
- **Depends on**: plans/021-browser-rig-startup-recovery.md and 031-browser-tooling-portability.md
- **Category**: security / test tooling
- **Planned at**: `6d3d44f`, 2026-11-23
- **Covers finding**: 15

## Why and current state
`serve.mjs:22-33` resolves and reads requests without validating `Host`; its root is the entire working directory (`:8`). Binding to `127.0.0.1` (`:38-40`) prevents LAN connections but does not establish the requesting web origin or prevent a rebound hostname from reaching it. While running, every lexically contained repository file—including unrelated/untracked files—is readable. Restrict exposure to the documented loopback hosts and required fixture/runtime trees. This is local test-server hardening, not a claim that the extension has a remote vulnerability.

## Required compatibility
- Preserve `http://127.0.0.1:8080/test/...` and documented `http://localhost:8080/test/...` usage, including Host headers with the actual port.
- Fixtures import real modules from `/extension/` and helpers from `/test/`; inventory actual URLs/imports before setting allowlists.
- Reject unknown hostnames, malformed/missing HTTP/1.1 Host values, userinfo-like tricks, and repository paths outside approved trees before filesystem reads.
- Keep existing decode/path containment and loopback bind. Return generic statuses without file contents or local path disclosure.

## Scope
- `serve.mjs`
- One new dependency-free `scripts/serve-check.mjs` regression runner (or an equivalent focused addition to `scripts/check.mjs`)
- `package.json` script wiring and README test command mention if a new command is added

**Out of scope**: production extension code, CORS as a substitute for Host validation, network-facing support, dependencies, broad HTTP server rewrite, exposing docs/.git/plans/untracked root files.

## Commands
- `npm test` → existing static checks pass.
- `node scripts/serve-check.mjs` (or chosen command) → loopback requests succeed; hostile Host/header/path cases fail before reads; unrelated root files are denied.
- `npm run harness`, `npm run e2e`, `npm run youtube-check`, `npm run verify-capture`, `npm run shots` where supported → every fixture/runtime import still resolves.

## Git workflow
One atomic commit on `advisor/deep-2026-11-23`: `fix(serve): restrict hosts and readable fixture trees`. No push/merge.

## Steps
1. Inventory fixture requests/imports and write regression tests first. Spawn only the isolated worktree's server on the test port, ensure no existing occupant, and always close it in `finally`. Include encoded traversal, sibling-prefix paths, absolute paths, unknown Host, uppercase valid loopback Host, explicit port, missing Host, `/README.md`, `/plans/...`, `/.git/...`, and an untracked sentinel file created inside the worktree root (clean it up).
2. Validate Host against parsed expected loopback hostname/port forms before any filesystem access. Restrict readable files to `test/` and `extension/` trees (plus any specifically discovered required files); do not serve the whole repository. Preserve real path containment, including resolved-path checks if links can escape allowed roots.
3. Return correct existing MIME/content behavior for allowed files and a small generic 400/403/404 response for denied cases. Run the full fixture battery to find any missed legitimate file; add only evidence-based exceptions, never root-wide fallback.

## Done criteria
- [ ] Unexpected Host values cannot retrieve any file through the fixture server.
- [ ] Only required fixture/runtime trees are readable; repository metadata/root/untracked files are denied.
- [ ] Loopback hostname variants and all legitimate fixture imports continue working.
- [ ] Built-in negative/positive regressions and all supported browser suites pass; no dependency added.

## STOP conditions
- A required browser fixture loads a currently undocumented path outside `test/`/`extension/`; report the exact request and add only a narrowly justified plan amendment through the reviewer.
- Port collision prevents isolated tests; fail with a named message rather than attaching to another server.
- Host parsing behavior differs across Node's HTTP parser and URL interpretation; use measured requests and stop rather than trusting one parser.
- A fix requires extension/CORS/product changes.

## Maintenance notes
Keep this server loopback-only and fixture-specific. Any new fixture dependency outside allowed trees requires an explicit test and allowlist decision; never solve it by restoring the repository-root fallback.
