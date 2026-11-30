---
name: loopsync-run
description: Default entry point for building in this repo. Use when the user asks to add, build, fix, change, implement, or refactor something, including one-line fixes; gives a list of features or bugs; or names a GitHub issue to build. Picks a quick-fix, backlog, or issue path, asks the right questions, then drives loopsync (start, plan, wave, verify, review) to a verified branch in the background.
---

# loopsync-run

The user talks; you run loopsync. Never ask the user to type loopsync commands.
Call the loopsync MCP tools (`start`, `task`, `wave`, `verify`, `receipt`, `pr`).
If they are not available, run the same `loopsync <tool> --json` CLI commands yourself.

## 1. Pick a path

Classify the request by blast radius, not by the words the user chose.

| Signal | Path | Read |
| :--- | :--- | :--- |
| Names an issue (`#42`, an issue URL, "build issue 42") | Issue | `references/issue.md` |
| Two or more independent items, or one item that needs a schema migration, touches several subsystems, or adds a new user-facing surface | Backlog | `references/backlog.md` |
| One small change with a clear outcome | Quick fix | `references/quick.md` |

Before you classify, read only the code the request touches (read-only). If you are
unsure between Quick fix and Backlog, pick Backlog. If a Quick fix grows past its limits
while you explore, stop, tell the user why, and switch to Backlog.

## 2. Questions

- Ask with the structured question tool (for example `AskUserQuestion`) when it exists.
  Put the recommended option first. Ask all questions of one round together.
- Ask only what the code, issue, `AGENTS.md`, and `INVARIANTS.md` cannot answer.
  Never ask what you can find out yourself.
- When no question blocks the work, state your assumptions in one short list and go on.

## 3. Acceptance criteria

Every path ends its intake with 1–7 acceptance criteria. Each criterion must be
checkable from a diff, an exit code, a test, or a log. Reject vague wording such as
"works well" or "is fast". Include what is out of scope when it is not obvious.
`SPEC.md` is fixed when `start` runs, so settle the criteria before you call it.

## 4. Run the loop (all paths)

1. `start` with the criteria (see the path file for `prompt` or `issue`). Keep the
   returned `runId` and `worktreePath`.
2. Plan: follow the `loopsync-plan` skill to write `tasks.json` with disjoint
   `ownedPaths`. A quick fix is usually one task in wave 0.
3. `wave` with the `runId`. A wave can run for many minutes. Tell the user the work runs
   in the background and that they can keep talking. Do not poll in a loop.
4. When the wave returns, read its result. On a failed task, use `task` with
   `op: "retry"` once. If the same failure repeats, stop and report the blocker.
5. Repeat step 3 until no `pending` task is left. Then `verify` on the worktree.
6. Review: follow the `loopsync-review` skill in a fresh context with no edit tools
   (a read-only subagent when available). Fix real findings as new tasks, then repeat.
7. Report in five lines or fewer: what changed, the branch, the receipt (`passed`,
   guard, drift, Tier 1), open questions, and the next step.

## 5. Hard rules

- Opening a PR, creating issues, and pushing publish to GitHub. Do them only after the
  user approves in this conversation. `pr` needs a passing receipt for `HEAD`.
- Never edit `SPEC.md`, protected paths from `loopsync.json`, or the user's checkout.
  All product edits happen in the run worktree.
- Never weaken or skip a check to make `verify` pass.
- Do not start a second path while a run is active unless the user asks.
