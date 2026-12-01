---
name: loopsync-spec
description: Turn a GitHub issue or feature request into a loopsync SPEC.md with numbered acceptance criteria, a dependency-ordered tasks.json, and a rendered EXECUTION.md. Use before any coding starts in a loopsync run.
---

# loopsync-spec

Produce a plan that a fresh-context agent can execute without this conversation.

## Read first

- `AGENTS.md` and `INVARIANTS.md`
- `loopsync.json` or `loopsync.yaml` (protected paths, Tier 1 checks, budgets)
- The issue text and relevant source files

## Procedure

1. Run `loopsync probe --json` to learn the detected Tier 1 checks and git base.
2. Ask at most three blocking questions. If none block, decide and state the assumption.
3. Write `.loopsync/runs/<run-id>/SPEC.md` with YAML frontmatter:

   ```yaml
   ---
   run_id: issue-42
   issue_number: 42
   base_sha: <full sha>
   criteria_ids: [AC-1, AC-2]
   ---
   ```

   Then add numbered criteria `**AC-1** — ...` that a checker can verify from
   `git diff`, exit codes, or logs. No vague criteria such as "works well".
4. Write `tasks.json` with `runId`, `specSha256`, `baseBranch`, `currentWave`,
   `budget`, and `tasks[]`. Each task has `id`, `wave`, `title`, `dependsOn`,
   `ownedPaths`, `status`, `attempts`, `failureHashes`, `commitSha`.
   - One task = one small, reviewable change.
   - Same wave = independent; `dependsOn` crosses waves only.
   - `ownedPaths` must not overlap between tasks unless they are sequential.
   - Give each task `context` pointers to the code it must read first.
5. Run `loopsync task list --run-id <run-id>` (or the `task` MCP tool with op `list`)
   to validate `tasks.json` and render `EXECUTION.md` (do not hand-edit it).
6. Report the run id, task count, and wave count. Stop. Do not write product code.

## Rules

- `SPEC.md` is immutable after the run starts. Change tasks, not criteria.
- Prefer fewer, thicker tasks over many trivial ones.
- Include verification work (tests) as tasks with `ownedPaths`.
- Never modify protected paths listed in `loopsync.json`.
