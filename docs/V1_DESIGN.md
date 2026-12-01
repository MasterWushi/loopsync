# loopsync V1 — Design

V1 builds the items in `BUILD_SPEC.md` §6 "V1". The spec names them only; this file is the
contract for how they work. All rules in `INVARIANTS.md` still apply: every new primitive is a
`defineAction` in `src/actions/`, registered in `registry.ts`, and exposed by CLI and MCP.

## 1. Harness abstraction + Pi and OpenCode adapters

- `src/harnesses/types.ts`: one `Harness` interface.
  ```ts
  interface HarnessLaunchOptions {
    cwd: string; prompt: string; mode: "plan" | "work";
    maxBudgetUsd?: number; timeoutSec: number;
    mcpConfigDir: string;   // where a harness may write its temp MCP config
    logPath: string;        // full raw stdout/stderr spillover
    signal?: AbortSignal;
  }
  interface HarnessResult { exitCode: number; durationMs: number; timedOut: boolean; logPath: string; excerpt: string }
  interface Harness { name: "claude" | "codex" | "pi" | "opencode"; buildArgv(o): { cmd: string; args: string[] }; launch(o): Promise<HarnessResult> }
  ```
- `claude.ts` and `codex.ts` implement it (keep their current argv). Add `pi.ts` and `opencode.ts`.
  Take flags from the installed CLIs (`pi --help`, `opencode run --help`), not from memory.
  `mode: "plan"` must map to each CLI's read-only / no-edit setting where one exists.
- `src/harnesses/index.ts`: `getHarness(name)`.
- `launch` spawns with an argv array (no shell), enforces `timeoutSec` (SIGTERM, then SIGKILL),
  writes redacted output to `logPath`, and returns a loud head/tail excerpt (reuse tier1 truncation).

## 2. Wave fan-out (`wave` action)

`loopsync wave --run-id <id> [--role <role>=<harness>:<model>[@<provider>]]... [--harness <name>] [--max-workers 4] [--dry-run]` runs **one** wave.

`--role` is repeatable and also accepts `,fallback=<harness>:<model>[@<provider>]`. The MCP
`wave` tool takes `roles: string[]`. Role precedence, highest first: CLI `--role`, repo
`loopsync.json` `roles`, active profile, global config, built-in defaults. The builder role
defaults to `pi` with `deepseek-v4.1-flash`. The `harness` input sets only the builder harness
and loses to `--role builder=...`; `harness.model` sets the builder model only when repo
`roles.builder.model` is absent. A Claude builder model fails before any worker starts, but a
Claude harness with a non-Claude model is allowed. Unsupported role fields such as
`reasoningEffort` are dropped with a warning. Attempt telemetry records `role`, `harness`,
`model`, and `provider` when set.

1. Load `tasks.json`. The wave is the lowest `wave` number with a task not `done`.
   Tasks in that wave must have all `dependsOn` tasks `done`; else fail.
2. The run worktree (`.loopsync/worktrees/<runId>`, branch `loopsync/<runId>`) is the **candidate**.
3. For each pending task, create a worker worktree `.loopsync/worktrees/<runId>--<taskId>` on
   branch `loopsync/<runId>--<taskId>` from candidate `HEAD`.
4. Launch workers in parallel with a **5-second stagger** between starts (the first worker warms the
   provider prompt cache for the shared prefix). Cap at `--max-workers`.
5. Worker prompt = static prefix (AGENTS.md content if present, pinned SPEC.md, the task with its
   optional `context` read-first pointers) then the dynamic suffix (attempt number, last failure
   excerpt, budget). No timestamps or ids in the prefix.
6. Workers never commit or push. After a worker exits cleanly, the orchestrator commits its
   changes (`loopsync(<taskId>): <title>`) in the worker worktree, then asserts:
   worktree toplevel is correct; the remote branch was not pushed; every changed path matches the
   task's `ownedPaths` (if non-empty) and no protected path is changed.
   A worker that breaks a guard fails its task. If an attempt fails and leaves dirty changes that
   no other guard rejected, the orchestrator commits them as `wip: failed attempt for <taskId>` and
   saves the commit to a ref, so the next attempt can reuse it; in direct mode the candidate is
   reset to its pre-wave SHA.
7. Integrate: cherry-pick each successful worker's commits onto the candidate in task-id order.
   A cherry-pick conflict aborts the cherry-pick and fails that task.
8. Run `verify` on the integrated candidate (worker-green is not candidate-green).
   Pass: mark the wave's tasks `done` with `commitSha`, advance `currentWave`.
   Fail: increment `attempts`, append `failureHash`; apply the 3x identical-hash abort and
   `maxWaveRetries`; reset the candidate to its pre-wave commit (`git reset --hard` **only** inside
   the asserted candidate worktree).
9. Remove worker worktrees and branches. Re-render `EXECUTION.md`. Enforce `maxTaskWallClockSec`
   per worker and `maxRunWallClockSec` from `state.startedAt`.
- `--dry-run` prints the plan (tasks, worktrees, argv) and changes nothing.
- Tests use a fake harness (a tiny script) — never a real model.

## 3. PR review thread ingestion (`reviews` action)

`loopsync reviews --run-id <id> [--pr <N>]` (PR number from state if omitted).
- `gh api graphql -F pr=<N> -f owner=<o> -f name=<r> -f query=...` — `-F` for the integer.
  Query `repository.pullRequest(number:$pr).reviewThreads(first:100)` with `isResolved`, `isOutdated`,
  `path`, `line`, and `comments(first:50){ author{login} body url createdAt }`. Follow `pageInfo` cursors.
- Output: unresolved, non-outdated threads; bodies redacted and each capped (loud truncation).
- Write full JSON to `.loopsync/runs/<id>/reviews.json`; return a bounded summary.

## 4. CI failure ingestion + single infra rerun (`ci` action)

`loopsync ci --run-id <id> [--rerun-infra]`.
- `gh run list --branch <branch> --json databaseId,name,status,conclusion,headSha,url --limit 20`;
  only runs whose `headSha` equals the run branch head.
- For each failed run: `gh run view <id> --log-failed` → full log to `logs/ci-<id>.log`
  (redacted), loud excerpt in the result.
- Classify each failure as `infra` or `code` with a fixed regex list (runner lost / shutdown signal,
  `ECONNRESET`, `ETIMEDOUT`, HTTP 5xx from registries, rate limit, `No space left on device`,
  "The operation was canceled" without test output). Unknown = `code`.
- With `--rerun-infra`: `gh run rerun <id> --failed` for `infra` failures, **at most once per run id**,
  recorded in `state.json` `ciReruns[]`. A second request returns `skipped: already rerun`.

## 5. Brownfield baseline (`baseline` action + verify subtraction)

`loopsync baseline [--ref <base>]` runs Tier 1 at the base commit (in a temp detached worktree)
and writes `project.baselinePath` (default `.loopsync/baseline.json`):
`{ version: 1, baseSha, createdAt, checks: { [id]: { exitCode, failureHash?, signatures: string[] } } }`.
- `signatures` = normalized failure lines: lines that match error/fail markers, with the worktree path,
  `:line:col` numbers, durations, and timestamps removed; de-duplicated and sorted.
- In `verify`, when a check fails and a baseline exists: if its `failureHash` equals the baseline hash,
  or every signature is in the baseline set, the check result is `passedWithBaseline: true` and does
  not fail the receipt. New signatures still fail. The receipt table shows "pass (baseline)".

## 6. Dynamic `ProjectAdapter` plugins

- `project.adapter` in `loopsync.json` / `loopsync.yaml` is a path to a `.js`, `.mjs`, or `.ts` module
  (Node ≥ 22.18 strips TS types natively; on failure, report a clear error that names the Node version).
- The path must resolve inside the repo root. The module's default export implements `ProjectAdapter`
  (`src/adapters/types.ts`); validate its shape at load time.
- When an adapter is configured, `verify` and `probe` use it: `validate(ctx)` then
  `test(ctx, "affected")` then `build?(ctx)`. Config `verification.tier1` is not used for that run.

## 7. `LOOPS.md` runner (`loops` action)

`LOOPS.md` is committed in the consumer repo. Each loop is a `## <name>` section with a fenced
` ```yaml ` block, then free Markdown that becomes the prompt suffix:
```yaml
trigger: { label: "loopsync:fix" }   # open issues with this label
harness: claude
maxIssues: 1
```
- `loopsync loops list` — parse and validate; print loops.
- `loopsync loops run <name> [--dry-run]` — for each matching open issue without an open loopsync PR
  (up to `maxIssues`): `start` → `wave` until all tasks are done or a breaker trips → `verify` → `pr`.
  `start` seeds one task from the issue when no `tasks.json` plan exists yet.
- Sequential across issues. Stops at the first breaker trip. Never merges.

## 8. Worktree dependency setup

A fresh git worktree has no `node_modules` or `.venv`, so Tier 1 fails on missing dependencies.
Every loopsync-created worktree (`start` candidate, `wave` workers, `baseline` temp worktree) runs
`setupWorktree(repoRoot, worktreePath, config, project)` from `src/git/worktree-setup.ts` right
after `git worktree add`:

- `worktree.setup.linkPaths` (optional) lists directories to link from the main checkout into the
  worktree. Defaults by detected ecosystem: Node -> `node_modules`, Python -> `.venv`, other
  ecosystems -> nothing. A configured list replaces the defaults. Only paths that exist in the
  main checkout are linked; a path that already exists in the worktree (for example a tracked
  file) is left alone.
- Every linked path is appended as `/<path>` (no trailing slash; `node_modules/` does not match a
  symlink) to the untracked `<git-common-dir>/info/exclude`. Lines are de-duplicated. Tracked
  files are never edited.
- `worktree.setup.commands` (`{ id, cmd, timeoutSec }`, default `timeoutSec` 600) then run in the
  worktree through the Tier 1 runner: redacted output, loud truncation at `toolOutputMaxChars`,
  full log under `.loopsync/`. A non-zero exit fails the operation with the command id, exit code,
  and log path.

`wave` warns when a worker's changed paths include a file from `guards.lockfiles`: the shared
linked dependency directory may be stale. `--dry-run` paths only plan; they create no worktree and
run no setup.

## 9. Task editing (`task` action)

`loopsync task <op> --run-id <id>` edits `.loopsync/runs/<id>/tasks.json`. Every op validates the
whole file with `tasksJsonSchema`, rejects unknown `dependsOn` ids, self-dependencies, and
dependency cycles, writes atomically, and re-renders `EXECUTION.md`.

- `task list --run-id <id>` — print every task and the run budget.
- `task add --run-id <id> --title <t> [--wave N] [--depends-on T1,T2] [--owned-paths a,b]` —
  append a task. The id is `T<n>`, where `n` is the highest numeric task suffix plus one.
- `task set --run-id <id> --id T1 [--title] [--wave] [--depends-on] [--owned-paths]` — change
  fields in place. An unknown id fails.
- `task retry --run-id <id> --id T1` — set a `failed` or `blocked` task back to `pending`.
  Keeps `attempts` and `failureHashes`; clears `commitSha`. Refuses `completed`, `skipped`,
  `pending`, and `in_progress`.
- `task budget --run-id <id> [--max-run-usd]
  [--max-task-wall-clock-sec] [--max-run-wall-clock-sec]` — change the run budget.
- CLI list flags split on commas: `--owned-paths a,b` and `--owned-paths ""` (clears). MCP
  clients pass arrays directly.

## 10. Harness isolation from user settings

A headless worker must not run with the developer's personal CLI setup: user MCP servers, hooks,
plugins, output styles, and global instruction files can change behavior and cost. The config field
`harness.inheritUserSettings` (default `false`) controls this. Each harness applies the strongest
isolation its CLI supports.

| Harness | Added when `inheritUserSettings` is `false` | Still inherited |
| :--- | :--- | :--- |
| Claude Code 2.1.332 | `--setting-sources project,local` skips the user settings source (MCP servers, hooks, output style, `~/.claude/CLAUDE.md`); `--strict-mcp-config` keeps only the `--mcp-config` loopsync server plus the repo servers selected by `harness.toolPruning` | Managed/policy settings and plugins |
| Codex CLI 0.172.0 | `exec --ignore-user-config` skips `$CODEX_HOME/config.toml` (user MCP servers and profiles); `--ignore-rules` skips user and project `.rules` files. Auth still uses `CODEX_HOME`. loopsync's server and the pruned stdio repo servers are added as `-c mcp_servers.<name>...` overrides, which apply even with `--ignore-user-config` | Global `$CODEX_HOME/AGENTS.md` (no flag; relocating `CODEX_HOME` breaks auth) |
| Pi | `--no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp`. Plan mode still uses `--tools read`, a built-in tool, so it needs no extension. Pi reads MCP only from `~/.pi/agent/mcp.json` and a trusted project `.pi/mcp.json`, so it gets no loopsync server; its workers run `loopsync verify` in the shell | `~/.pi/agent/settings.json` |
| OpenCode 2.4.3 | Env `OPENCODE_DISABLE_CLAUDE_CODE=1` stops it reading `~/.claude/CLAUDE.md`, Claude skills, and the Claude Code prompt. `opencode run` has no isolation flags. `OPENCODE_CONFIG_CONTENT` always carries loopsync's server and the pruned stdio repo servers, merged over the other config sources | Global `~/.config/opencode` config (MCP servers, agents, AGENTS.md); moving config dirs risks auth |

- Do not use Claude Code `--bare`: it disables OAuth/keychain auth and only accepts
  `ANTHROPIC_API_KEY`. Do not use `--safe-mode`: it drops the loopsync `--mcp-config` server and
  keeps the user output style.
- `inheritUserSettings: true` restores the exact pre-isolation argv, for debugging or for users who
  deliberately configure a CLI globally. Pruned repo MCP servers are still written to the config.
- `harness.toolPruning` gives each worker only the servers of the selected custom tools (from
  `harness.toolPruning.mcpServers`, else `.mcp.json`): Claude writes them to its own temporary
  config file, Codex receives `-c` overrides with env values forwarded through the spawn
  environment (`env_vars`, never argv), and OpenCode receives them in
  `OPENCODE_CONFIG_CONTENT`, so concurrent workers never share a config. Pi has no per-launch
  MCP config and gets none; its prompt tells it to run `loopsync verify`.
- Only stdio servers (`command`, `args`, `env`) convert to Codex and OpenCode. A url/SSE server
  is skipped there; Claude still receives it unchanged.
- `wave --dry-run` prints the real argv and harness env names, redacts secrets in argv, and
  replaces every env value with `<redacted>`, so the applied isolation is visible without
  starting a model or printing credentials.
