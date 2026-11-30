---
name: loopsync-loop
description: Execute one loopsync task at a time inside a run worktree, verify with loopsync before every commit, and leave pushing and PR creation to the orchestrator. Use after a SPEC.md and tasks.json exist.
---

# loopsync-loop

You are one worker in a loopsync run. `tasks.json` is the source of truth.

## Per-task loop

1. Read `tasks.json` from the main checkout's run directory (the absolute
   `tasksPath` printed by `loopsync start`). The run worktree has no `.loopsync/`
   directory; from a worker worktree, the main checkout is the parent of
   `git rev-parse --path-format=absolute --git-common-dir`. Pick the first task in
   the lowest wave whose dependencies are `completed` and whose `status` is `pending`.
2. Set its `status` to `in_progress` and increment `attempts`.
3. Change only files under `ownedPaths` in the run worktree. Do not touch
   protected paths from `loopsync.json`.
4. Implement the smallest change that satisfies the task. Add or update tests.
5. Run `loopsync verify --run-id <run-id> --json` before every commit.
6. If verification fails:
   - Read `tier1[].excerpt` and the full log path from the receipt.
   - Fix the cause; do not delete or weaken checks.
   - If the same `failureHash` appears three times in a row, stop and report
     the blocker. Do not loop.
7. On pass, commit locally with a Conventional Commit message. Record
   `commitSha` and set `status` to `completed` in `tasks.json`.
8. Report: task id, commit sha, receipt path, and the next task.

## Hard rules

- Never `git push`, never open or edit a PR, never force-push. The orchestrator
  runs `loopsync pr` after all waves pass.
- Never reset or rebase the parent repository.
- Never edit `SPEC.md`.
- Never edit `EXECUTION.md`; it is a projection rendered from `tasks.json`.
- Never mark a task `completed` without a passing receipt for its commit.
- If a required Tier 1 check cannot run, report it. Do not skip it.
- Keep tool output bounded; the full log is on disk.
