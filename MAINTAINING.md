# Maintaining this branch

`extended` is `main` plus the Shazam provider. `main` is the public version and
must never contain Shazam code or wording, or this file.

## After committing on main
1. Start with a clean tree. Run git fetch, then fast-forward both branches.
2. git switch extended && git merge main
3. Conflicts: LICENSE stays GPL-3.0. README.md keeps its disclaimer and takes
   main's other changes. Elsewhere, keep both behaviours.
4. Check that extension/lib/signature.js and extension/lib/shazam.js exist,
   extra-providers.js registers Shazam, and LICENSE is still GPL-3.0.
5. Run npm test, npm run harness and npm run e2e. Stop and report any failure.
6. git switch main

## Rules
- Shared work goes on main; Shazam-only work goes on extended.
- Never merge extended into main or cherry-pick Shazam files to it.
- Push only when asked.

## After a fresh clone
git switch extended (this creates the local branch), then git switch main.
Recreate AGENTS.md with a line pointing here, and CLAUDE.md containing
@AGENTS.md. Add both to .git/info/exclude.
