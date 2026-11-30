# Backlog path

Use for a list of features or bugs, or for one request that is too large for a quick
fix. You interview the user longer, turn the answers into GitHub issues, then build
the issues one by one with little further input.

## 1. Interview

1. Read the code each item touches. Search open issues for duplicates:
   `gh issue list --state open --search "<keywords>"`. Reuse an existing issue instead
   of a duplicate.
2. Ask in rounds of at most five questions. Each round targets the items that are
   still the most unclear. Cover, for each item: the expected behavior, edge cases,
   what is out of scope, and the priority.
3. Stop when every item has testable acceptance criteria and a clear scope, or when
   the user says to go on. Record any remaining assumption in the issue body.

## 2. Split into issues

- One issue is one independently shippable change with one user-facing outcome.
  Split an item that needs more than one PR.
- Give each issue: a title, a short context, a `## Acceptance criteria` section as a
  `- [ ]` checklist, an out-of-scope line when useful, and its dependencies.
- Order the issues by dependency, then by the user's priority.

## 3. Approve, then create

1. Show the full list in one message: number in order, title, criteria count, and
   `blocked by`. Ask one question: create these issues, then build and land them on the
   local base branch one by one? Creating issues is public; wait for a yes. Landing
   needs no further approval; pushing and PRs stay off unless the user asks.
2. Create a parent tracking issue, then each child:
   - `gh label create loopsync --force` (once).
   - `gh issue create --title "..." --body-file <file> --label loopsync --parent <parent>`
   - Add `--blocked-by <n>` for each dependency. If the installed `gh` does not support
     `--parent` or `--blocked-by`, write `Part of #<parent>` and `Blocked by #<n>` in
     the body instead.
3. Report the created issue numbers.

## 4. Build

Work without the user. Do not ask questions; the interview already answered them.

1. Take the next issue whose dependencies are landed in this session or closed.
2. Run the issue path for it (`references/issue.md`). Each run ends with `land`, so the
   next issue starts from a base branch that already contains its dependencies.
3. If an issue fails after one retry, or its review blocks twice on the same finding,
   `clean` its run, comment the blocker on that issue, skip the issues that depend on
   it, and continue with the independent issues.
4. At the end, report one line per issue in plain words: number, status (landed,
   blocked, skipped), the landed commit, and the blocker. Then ask one question: push
   the landed commits to GitHub (this closes the issues)?
