# INVARIANTS

These rules are non-negotiable. Enforce them in compiled TypeScript, never in prompts.

1. **Substrate, not a runtime.** loopsync gives repo isolation, closed-loop verification,
   durable on-disk state, and GitHub lifecycle automation. Users bring their own agent and models.
2. **Code is law.** Branch protection, drift guards, output truncation, timeouts,
   protected-path locks, secret redaction, and verification gates live in `src/`, not in skills.
3. **CLI + MCP parity.** Each primitive (`probe`, `verify`, `drift`, `start`, `pr`) is defined once
   with `defineAction` + a Zod schema in `src/actions/`, and is exposed by both
   `loopsync <cmd>` and the `loopsync-mcp` stdio server through `src/actions/registry.ts`.
4. **Stack-agnostic.** Detect Node, Python, Rust, Go, and Make repos in <100ms.
   `loopsync.json` / `loopsync.yaml` override detection.
5. **JSON is canonical state.** `tasks.json` and receipts are the source of truth.
   `EXECUTION.md` is only a rendered projection.

## Git / gh safety guards (must exist in code)

- Abort with exit code 40 before checkout of a cross-repository (fork) PR.
- `git push -u origin HEAD` before `gh pr create`; always pass `--head <branch>`.
- PR bodies go to `.loopsync/runs/<id>/pr-body.md` and use `--body-file <path>`. No stdin, no subshell.
- Assert a non-empty `git branch --show-current`. Strip any `owner:` prefix from branch names.
- Integer GraphQL variables use `-F`, never `-f`.
- Workers commit locally only. Only the orchestrator pushes. Assert the worktree toplevel.
- Tool output is capped at 4,000 chars (40% head / 60% tail) with a loud
  `[... TRUNCATED ... full log saved to <path> ...]` banner. The full log is always on disk.
- Redact secrets before writing logs, receipts, or `pr-body.md`.
