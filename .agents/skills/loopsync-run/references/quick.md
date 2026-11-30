# Quick fix path

Use for one small change with a clear outcome: a bug with a known symptom, a flag, a
message, a small behavior change. Limits: about five files or fewer, no schema
migration, no protected path, no new user-facing surface. Past a limit, switch to
the backlog path and tell the user why.

## Steps

1. Read the code the change touches. Find the tests that cover it.
2. Ask at most three questions in one round, only if an answer changes the code you
   will write. Typical topics: the exact expected behavior, the edge case, what must
   not change. If nothing blocks, list your assumptions instead and continue.
3. Write 1–3 acceptance criteria. One must name the test that proves the fix.
4. Call `start` with:
   - `prompt`: the user's request plus the answers and assumptions, in plain text.
   - `title`: a short imperative title, for example "Add --json flag to status".
   - `criteria`: the list from step 3.
5. Continue with "Run the loop" in `SKILL.md`. Plan one task in wave 0 unless the
   change clearly splits into independent parts.
6. After `land`, report. Offer a push or a draft PR only as a next step; do not ask
   before landing.
