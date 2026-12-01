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

The user does not read code. You own correctness: an independent reviewer checks the
work, and you land it on the local base branch without asking.

1. `start` with the criteria (see the path file for `prompt` or `issue`). Keep the
   returned `runId` and `worktreePath`. Read its `warnings`. If a run fails or you must
   start over, call `clean` on the old `runId` first. Never leave unused runs behind.
2. Plan: follow the `loopsync-plan` skill to write `tasks.json` with disjoint
   `ownedPaths`. A quick fix is usually one task in wave 0.
3. `wave` with the `runId`. A wave can run for many minutes. Tell the user the work runs
   in the background and that they can keep talking. Do not poll in a loop.
4. When the wave returns, read its result. On a failed task, use `task` with
   `op: "retry"` once. If the same failure repeats, stop and report the blocker.
5. Repeat step 3 until no `pending` task is left. Then `verify` on the worktree.
6. Independent review. Never review your own work, at any diff size. Start a fresh
   subagent with no edit or write tools, give it only the `runId` and the worktree path,
   and tell it to follow the `loopsync-review` skill and return its verdict.
   - `BLOCK`: add each required fix as a task, then go back to step 3. After two
     `BLOCK` verdicts on the same finding, stop and report it.
   - If you cannot start a separate reviewer, stop. Do not land. Tell the user why.
7. `APPROVE`: call `land` with the `runId` and
   `review: { passed: true, reviewer: "<subagent name>", summary: "<verdict lines>" }`.
   `land` rebases on the base branch when it moved, verifies again, fast-forwards the
   local base branch, and removes the worktree. It never pushes. If `land` fails, read
   the error, fix the cause in the run (or `clean` and start again), and retry once.
8. Continue in a new session. Each run gets its own session, because a long session
   reads all of its old context again on every turn. After `land` (or `clean`), do not
   call `start` again in this session. When more work is queued (a backlog), write a short
   handoff: the base commit, the next item, its criteria, and open decisions. If your host
   has a tool that starts a new thread or session, start one with the handoff. Otherwise
   give the handoff to the user and tell them to start a new session. Then report.
9. Report in five lines or fewer, in plain words for a reader who does not read code:
   what changed for the user, the landed commit, the checks that passed, open
   questions, and what is next.

## 5. Hard rules

- Never push and never create issues or PRs without a yes from the user in this
  conversation. Landing on the local base branch needs no approval.
- Never land without a passing `verify` and an `APPROVE` from an independent reviewer.
- Never edit `SPEC.md`, protected paths from `loopsync.json`, or the user's checkout.
  All product edits happen in the run worktree; only `land` updates the base branch.
- Never weaken or skip a check to make `verify` pass.
- Do not start a second path while a run is active unless the user asks.
- One run per session. Never call `start` in a session that already landed or cleaned a run.
