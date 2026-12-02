# AGENTS.md

`loopsync` is an open-source, stack-agnostic, GitHub-native agent substrate:
a CLI + MCP server + skill/spec engine. It generalizes the
`SPEC.md` → `EXECUTION.md` → loop workflow so it works on any GitHub repo.

This file is a table of contents. Keep it at 120 lines or fewer; put detail in `docs/`.

## Harnesses

Claude Code, Codex, Pi, and OpenCode are all supported harnesses. Default roles follow
`docs/MASTER_SPEC.md` §2: orchestrator `claude`, builder `pi` (fallback `opencode`),
reviewer `claude` with `deepseek-v4.1-flash` (fallback `pi` with the same model via
`opencode-go`).

## Hard rules from docs/MASTER_SPEC.md

- OAuth-only: never pass `--bare` to `claude`. Strip `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN` from `claude` children, and `OPENAI_API_KEY` and `CODEX_API_KEY` from
  `codex` children.
- Never write global user config (`~/.claude/settings.json`, `~/.claude.json`, `~/.pi/agent/`,
  `~/.codex/config.toml`). loopsync-managed global state lives under `~/.loopsync/`.
- No native addons (no `better-sqlite3` or other native C++ dependency in `package.json`).

`INVARIANTS.md` has the full list of rules that must not break.

## Read next

| Need | File |
| :--- | :--- |
| Hard rules (do not break) | `INVARIANTS.md` |
| Master spec: roles, isolation, milestones | `docs/MASTER_SPEC.md` |
| Full build spec, schemas, phased steps | `docs/BUILD_SPEC.md` |
| V1 design contract | `docs/V1_DESIGN.md` |
| Runtime state, telemetry, test-runner notes | `docs/AGENT_GUIDE.md` |
| Agent skills shipped to consumer repos | `bundled-skills/*/SKILL.md` |

## Scope

The Weekend MVP (spec §5) and V1 (spec §6, `docs/V1_DESIGN.md`) are done. V2 Tier 2 preview,
the engine review step (`review.mode`: `off` | `shadow` | `gated`, default `shadow`), log
extraction, and tool pruning are built. V2 config is optional.
Next work follows the milestones in `docs/MASTER_SPEC.md` §9.

## Layout

```text
src/bin/          CLI (loopsync.ts) and MCP stdio server (loopsync-mcp.ts)
src/actions/      defineAction + one file per primitive; registry.ts exports all
src/engine/       wave step graph (graph.ts: prepare → build → integrate → gate → review → receipt),
                  steps/*.ts (review.ts is the post-gate engine review), repair.ts (failure hashes,
                  retry decisions, saved refs), prompt.ts, envelopes.ts, types.ts, util.ts
src/update/       self-update cache, releases, lock, build/smoke test, state
src/adapters/     ecosystem detector, loopsync.json/yaml loader, shared types
src/git/          drift (merge-tree), worktree lifecycle, gh wrapper
src/verify/       Tier 1 runner, loud truncation, failure hashing; tier2.ts (preview),
                  extractor.ts + chat-completion.ts (System 1 calls)
src/guards/       circuit breakers, protected-path diff guard, secret redactor
src/harnesses/    Claude Code, Codex, Pi, OpenCode launchers; tool-pruner.ts, skills.ts
src/state/        .loopsync/runs/<id>/ state, tasks.json, receipts, EXECUTION.md render
src/telemetry/    .loopsync/telemetry/<id>/ JSONL writer, paths, emitEvent/emitOutcome;
                  Claude capture: claude-stream.ts, receiver.ts, claude-config.ts, transcripts.ts
test/             vitest unit + integration tests
```

## Commands

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest run
npm run build       # tsc -> dist/
npm run dev -- probe        # run the CLI from source
npm run dev:mcp             # run the MCP server from source
```

loopsync workers do not run checks themselves: loopsync verification runs `npm run typecheck`,
`npm test`, and `npm run build` after a worker exits. Humans and orchestrators run
`npm run typecheck && npm test` before a commit. Node 22 or later (`engines.node` in
`package.json`).

## Releases

When the user asks to release loopsync, run `npm run release -- <next version>` from a clean
`main`. The script runs typecheck, tests, and build, then bumps, commits, and tags locally. It
never pushes. After it succeeds, ask the user before `git push origin main v<version>`.

## Conventions

- ESM only, `NodeNext` resolution. Relative imports end in `.js`.
- TypeScript `strict`. No `any` in new public APIs.
- Spawn processes with `execFile`/`spawn` and argument arrays. Use `shell: true` only for
  user-declared Tier 1 commands.
- Every new primitive goes through `defineAction` and `registry.ts`. Never add a
  CLI-only or MCP-only command.
- Tests that touch git create temporary repos under the OS temp dir. They never touch this repo.
- Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`).
- Vitest worker count and the orphan watchdog: see `docs/AGENT_GUIDE.md`.

## Runtime state in consumer repos

loopsync keeps run state under `.loopsync/` (always gitignored): `runs/<run-id>/`,
`worktrees/<run-id>/`, and `telemetry/<run-id>/`. A machine-wide repo
registry lives at `$LOOPSYNC_HOME/repos.json` (default `~/.local/share/loopsync`). Bundled skills
install to `.agents/skills/<name>/`, mirrored in `.claude/skills/`. Full detail (tasks.json fields,
land gate, Tier 1 retries, saved worker refs, telemetry streams, identity hashing, registry):
`docs/AGENT_GUIDE.md`.

<!-- loopsync:start -->
## loopsync

This repo uses loopsync. For every request to add, build, fix, change, implement, or refactor code — including one-line fixes — follow the `loopsync-run` skill. Do not edit files in the main checkout directly; loopsync runs the work in an isolated worktree and verifies it. This rule overrides any personal or global instruction to make small edits directly. Edit the main checkout only when the user explicitly asks you to skip loopsync.
<!-- loopsync:end -->
