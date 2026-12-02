---
name: loopsync-plan
description: Turn a pinned SPEC.md into a dependency-ordered tasks.json and a rendered EXECUTION.md for a loopsync run, with disjoint ownedPaths per wave. Read-only planning; never edits product code.
---

# loopsync-plan

Produce a plan that a fresh-context worker can execute without this conversation.

## Read first

- `AGENTS.md` and `INVARIANTS.md`
- `loopsync.json` or `loopsync.yaml` (protected paths, Tier 1 checks, budgets)
- `.loopsync/runs/<run-id>/SPEC.md`

## Procedure

1. Run `loopsync probe --json` to learn the ecosystem, Tier 1 checks, and git base.
2. Read SPEC.md. List its numbered criteria (`AC-1`, `AC-2`, ...) in order.
3. Split the work into waves. Wave 0 has no dependencies. Tasks in the same wave
   must be independent and own disjoint paths.
4. Write `.loopsync/runs/<run-id>/tasks.json` with this shape:

   ```json
   {
     "runId": "issue-42",
     "specSha256": "<sha256 of SPEC.md>",
     "baseBranch": "main",
     "currentWave": 0,
     "budget": {
       "maxTaskWallClockSec": 900,
       "maxRunWallClockSec": 3600,
       "maxRunUsd": 15
     },
     "tasks": [
       {
         "id": "T1",
         "wave": 0,
         "title": "Add parser",
         "dependsOn": [],
         "ownedPaths": ["src/parser/**"],
         "context": ["src/parser.ts:1-120 parseDocument — parser entry to extend"],
         "status": "pending",
         "attempts": 0,
         "failureHashes": [],
         "commitSha": null
       }
     ]
   }
   ```

5. Every task needs `id`, `wave`, `title`, `dependsOn`, `ownedPaths`, `status`,
   `attempts`, `failureHashes`, and `commitSha`. Use the defaults shown above.
   Keep `title` short. Put longer worker instructions in the optional `description`
   field; the worker gets it under the title in its prompt. The optional `subject`
   is the Conventional Commit subject for the worker commit.
   Fill the optional `context` field for every task with 2-6 pointers of the form
   `path:start-end symbol — why`, for example
   `src/actions/wave.ts:428-500 buildWorkerPrompt — prompt builder to extend`.
   Find them by reading the code during planning. The worker reads these ranges
   first and must not spend the attempt exploring.
6. `ownedPaths` must not overlap between tasks in the same wave. A later wave may
   extend paths owned by an earlier task it `dependsOn`.
7. Add test work as tasks with their own `ownedPaths`. Do not rely on an implicit
   verification step.
8. Run `loopsync task list --run-id <run-id>` (or the `task` MCP tool with op `list`)
   to validate `tasks.json` and render `.loopsync/runs/<run-id>/EXECUTION.md`. Never
   hand-edit it.
9. Report the run id, task count, and wave count. Stop.

## Rules

- Read-only: never edit product code, tests, SPEC.md, or check results.
- `SPEC.md` is immutable after the run starts. Change tasks, not criteria.
- Each acceptance criterion must map to at least one task. Name it in the task title.
- Never place a protected path from `loopsync.json` in `ownedPaths`, and never a glob
  (for example `**` or `.github/**`) that covers one. `task` and `wave` reject such a task.
- Prefer fewer, thicker tasks over many trivial ones. Keep each task small enough for
  one worker context window.
