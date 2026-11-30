---
name: loopsync-review
description: Read-only review of a loopsync diff and its verification evidence against SPEC.md acceptance criteria and INVARIANTS.md. Use before opening or merging a pull request.
---

# loopsync-review

Review evidence, not intentions. Do not edit, commit, or push.

## Inputs

- `SPEC.md` and `tasks.json` under `.loopsync/runs/<run-id>/`
- `AGENTS.md`, `INVARIANTS.md`, and `loopsync.json`
- The diff: `git diff <base-sha>...HEAD`
- Receipts: `loopsync receipt --run-id <run-id> --all --json` (every matching
  receipt, newest first in `receipts`)

## Procedure

1. Confirm every receipt is bound to a commit in the diff and has `passed: true`.
   A missing, stale, or failing receipt blocks the review.
2. Map each acceptance criterion `AC-<n>` in SPEC.md to concrete evidence: a diff
   hunk, a test, or a passing Tier 1 check. List unmapped criteria as failures.
3. Check every item in INVARIANTS.md. Report a violation with `file:line`.
4. Inspect the diff for:
   - changes outside the task's `ownedPaths`
   - protected paths from `loopsync.json`
   - weakened, skipped, or deleted checks and tests
   - secrets, absolute local paths, or unbounded log output
   - scope creep not required by any criterion
5. Check `tasks.json` against the diff: every `completed` task has a `commitSha` that
   exists and a passing receipt.
6. Report one verdict: APPROVE or BLOCK.

## Output

Use this shape:

```text
Verdict: APPROVE | BLOCK
Criteria: AC-1 pass, AC-2 fail (no test), ...
Invariants: none violated | <rule + location>
Findings: <file:line — issue>
Required fixes: <smallest change per finding>
```

## Rules

- Read-only: never edit code, tests, receipts, state, or EXECUTION.md.
- Evidence over opinion. Cite a path, command, receipt, or log for every claim.
- Do not re-run destructive commands or mutate the worktree.
- Never approve with an unmapped criterion, a failing receipt, or a protected-path change.
- Keep quoted output bounded; point to the full log path instead.
