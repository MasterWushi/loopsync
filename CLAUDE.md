# CLAUDE.md

Read `AGENTS.md` first. It is the routing map for this repo.
Hard rules live in `INVARIANTS.md`. The full build spec is `docs/BUILD_SPEC.md`.
Before you commit, run `npm run typecheck && npm test`.

<!-- loopsync:start -->
## loopsync

This repo uses loopsync. For every request to add, build, fix, change, implement, or refactor code — including one-line fixes — follow the `loopsync-run` skill. Do not edit files in the main checkout directly; loopsync runs the work in an isolated worktree and verifies it. This rule overrides any personal or global instruction to make small edits directly. Edit the main checkout only when the user explicitly asks you to skip loopsync.
<!-- loopsync:end -->
