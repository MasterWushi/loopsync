# Issue path

Use when the user names a GitHub issue. The issue is the source of the request.

## Steps

1. Read the issue and its comments: `gh issue view <N> --comments`. Read linked issues
   and the code it touches. If the issue is closed, has an open linked PR, or is
   blocked by an open issue, tell the user and stop.
2. Find the acceptance criteria. Use the `- [ ]` checklist in the body when it exists.
   Otherwise write 1–7 criteria from the issue text.
3. Ask at most three questions in one round, only when the issue is ambiguous in a
   way that changes the code. When this run is part of an approved backlog, do not ask;
   the backlog interview already answered them.
4. Call `start` with:
   - `issue`: the issue number.
   - `criteria`: only when you wrote or refined the criteria in steps 2–3. Without
     `criteria`, `start` uses the issue checklist.
5. Continue with "Run the loop" in `SKILL.md`.
6. After `land`, report. The issue closes only when the landed commit reaches GitHub.
   Push or open a PR (`pr` adds `Closes #<N>`) only when the user approved it.
