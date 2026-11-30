# `loopsync` — Technical Specification & Coding Agent Build Guide

> **Instructions for the Coding Agent:** Read this entire document before writing code. Your objective is to build the **Weekend MVP** of `loopsync`—an open-source, stack-agnostic, GitHub-native agent substrate (CLI + MCP server + skill/spec engine). Follow the architecture, schemas, starter code, and phased build steps below strictly. Do **not** build items listed under V1/V2 until the Weekend MVP exit criteria pass.

---

## 1. Mission & Core Design Laws

`loopsync` generalizes the `SPEC.md` → `EXECUTION.md` → `loop` workflow of `palsync` so it works on **any** GitHub repository and **any** coding harness (Claude Code, OpenAI Codex CLI, Pi, OpenCode) without building a custom agent runtime or model router.

### Non-Negotiable Invariants
1. **Substrate, not a runtime:** `loopsync` provides repo isolation, closed-loop verification, durable on-disk state, and GitHub lifecycle automation. The user brings their own coding agent and models.
2. **Prompts are suggestions; code is law:** Branch protection, 3-way merge drift guards, tool-output truncation, timeouts, protected-path locks, secret redaction, and verification gates MUST be enforced in compiled TypeScript code—never in system prompts.
3. **Strict CLI + MCP parity:** Every core primitive (`probe`, `verify`, `drift`, `start`, `pr`) is defined once with a Zod input schema and exposed identically as a CLI subcommand (`loopsync <cmd>`) and an MCP stdio tool (`loopsync-mcp`).
4. **Stack-agnostic by default:** Zero framework lock-in. Auto-detects Node, Python, Rust, Go, and Makefile repos in `<100ms`, with declarative overrides via `loopsync.json` / `loopsync.yaml`.
5. **JSON is canonical state; Markdown is projection:** Agents corrupt Markdown checklists. `tasks.json` and verification receipts are the machine-readable source of truth; `EXECUTION.md` is a rendered human-readable view.

---

## 2. Architectural Research & Design Rationale

### Key Lessons from 2026 Harness Benchmarks
* **Wave-based execution beats naive "Ralph loops" and unstructured swarms:** Naive stateless loops burn tokens rediscovering repo state and miss silent shortcuts; unstructured swarms cause merge conflicts. Plan an explicit dependency DAG upfront, run independent tasks in isolated worktrees per wave, and enforce a sequential verification barrier between waves.
* **Worker-green is not candidate-green:** Separate branches can pass local tests under incompatible assumptions. Always integrate worker commits into a single candidate commit and verify that integrated commit before advancing.
* **Keep `AGENTS.md` compact (~100 lines):** Monolithic manuals crowd out context and rot. `AGENTS.md` acts as a routing map pointing to `INVARIANTS.md`, `docs/`, and runnable checks. Pair with `.agents/skills/<name>/SKILL.md` (read natively by Codex, Pi, OpenCode, Copilot) and a 3–5 line `CLAUDE.md` shim.
* **Context & Prompt-Cache Engineering:**
  * Coding agents degrade past ~40% context utilization (the "Dumb Zone"). Keep tool outputs bounded and run fresh-context waves backed by on-disk state.
  * Exact-prefix prompt caching cuts 20-turn static-prefix input costs by 84%–89%. Keep immutable project context (`AGENTS.md`, Tier 1 probe, pinned `SPEC.md`) at the top of the prompt and append dynamic turn reminders (budgets, failure diffs) at the end. Never put timestamps or random IDs in the prefix.
  * **Loud head-and-tail truncation:** Write 100% of raw tool output to `.loopsync/runs/<id>/logs/`. Return at most 4,000 chars (40% head / 60% tail) with an explicit `[... TRUNCATED ... full log saved to <path> ...]` banner so the agent never hallucinates over missing lines.
* **Three-Tier Verification & System 1 Caveats:**
  * **Tier 1 (Deterministic):** `format:check → lint → typecheck → arch-boundaries → affected-tests → full-tests → build`.
  * **Tier 2 (Runtime/Visual — V2):** Headless Playwright CLI (`@playwright/cli`) ARIA snapshots (10x–100x smaller than raw HTML) + ephemeral server smoke tests. `loopsync preview --update-baseline` writes captured `<slug>.aria.yml` files to `verification.tier2.baselineDir` (default `.loopsync/baselines/tier2`), must resolve inside the repo, and skips ARIA-diff warnings for the routes it captures.
  * **Tier 3 (Independent Evidence Judge — V2):** Fast single-forward-pass System 1 models (Cloudflare Clef/Cleric, Jev) grade acceptance criteria strictly against raw artifacts (`git diff`, exit codes, logs)—never the agent's narrative. Default to **shadow mode** (`.loopsync/judge-eval.jsonl`) until calibrated (Cohen's κ ≥ 0.75, False Pass Rate ≤ 2%), with confidence-gated fallback to a cross-family frontier model. Calibration labels come from `loopsync land` (successful land sets `humanPrOutcome: pass` for the landed head), `loopsync ci` (a final CI result sets `ciOutcome`), and `loopsync judge-label` (explicit human/CI labels, including rejected runs). `loopsync judge-report` uses `humanPrOutcome ?? ciOutcome`.

### Code-Enforced Git & `gh` CLI Safety Traps
Every one of these traps MUST be prevented in code:

| Trap | Failure Mode | Required `loopsync` Code Guard |
| :--- | :--- | :--- |
| Untrusted fork PR checkout | Executes malicious PR scripts/prompt injections | Check `gh pr view <P> --json isCrossRepository --jq .isCrossRepository` before fetching; abort with exit code 40 if `true`. |
| Missing `--head` on `gh pr create` | `gh` hangs on interactive prompt in headless runs | Always `git push -u origin HEAD` first, then pass `--head <branch>` explicitly. |
| Stdin / subshell PR body | `--body-file -` or `--body "$(cat ...)"` can post empty bodies while exiting 0 | Write Markdown to `.loopsync/runs/<id>/pr-body.md` and pass `--body-file <path>`. |
| Detached HEAD / fork prefix | `gh pr list --head ""` drops filter; `owner:branch` returns `[]` | Assert non-empty `git branch --show-current`; strip any `owner:` prefix before querying. |
| GraphQL `$pr: Int!` mismatch | Passing `-f pr=123` sends string `"123"` and fails | Always use `-F pr=123` for integer GraphQL variables. |
| Worker pushes or parent reset | Workers corrupt remote branches or reset parent repo | Verify `git rev-parse --show-toplevel` matches `.loopsync/worktrees/...`; workers commit locally only; only orchestrator pushes. |

---

## 3. Target Repository Layout & Schemas

### `loopsync` Package Layout
```text
loopsync/
├── package.json
├── tsconfig.json
├── src/
│   ├── bin/
│   │   ├── loopsync.ts           # CLI entrypoint wired to action registry
│   │   └── loopsync-mcp.ts       # MCP stdio server wired to action registry
│   ├── actions/
│   │   ├── define-action.ts      # Single-source Zod action helper
│   │   ├── registry.ts           # Exports all actions (probe, verify, drift, start, pr)
│   │   ├── probe.ts
│   │   ├── verify.ts
│   │   ├── drift.ts
│   │   ├── start.ts
│   │   └── pr.ts
│   ├── adapters/
│   │   ├── detector.ts           # Zero-config ecosystem detector + loopsync.json loader
│   │   └── types.ts              # ProjectAdapter & EvidenceJudge interfaces
│   ├── git/
│   │   ├── drift.ts              # Side-effect-free git merge-tree --write-tree
│   │   ├── worktree.ts           # Isolated worktree creation, zdiff3/rerere setup, cleanup
│   │   └── github.ts             # gh CLI wrapper (issue view, fork guard, draft PR + receipt)
│   ├── verify/
│   │   └── tier1.ts              # Sequential runner, loud truncator, SHA-256 failure hasher
│   ├── guards/
│   │   └── circuit-breaker.ts    # Timeouts, 3x failure-hash abort, protected-path diff guard, secret redactor
│   ├── harnesses/
│   │   ├── claude.ts             # Claude Code headless launcher + --mcp-config emitter
│   │   └── codex.ts              # Codex CLI headless launcher + sandbox flags
│   └── state/
│       └── store.ts              # .loopsync/runs/<id>/state.json, tasks.json, receipts
└── bundled-skills/
    ├── loopsync-spec/SKILL.md    # Interview -> SPEC.md + tasks.json + EXECUTION.md
    └── loopsync-loop/SKILL.md    # Task -> verify -> commit -> receipt loop
```

### Consumer Repository Layout (Runtime State)
* **Committed (optional):** `AGENTS.md`, `CLAUDE.md`, `INVARIANTS.md`, `loopsync.json` (or `loopsync.yaml`), `LOOPS.md`, `.agents/skills/loopsync-*/SKILL.md`.
* **Gitignored (`.loopsync/`):**
  * `.loopsync/runs/<run-id>/SPEC.md` — Immutable spec with YAML frontmatter (`run_id`, `issue_number`, `base_sha`, `criteria_ids`) and numbered Acceptance Criteria (`AC-1`, `AC-2`, ...).
  * `.loopsync/runs/<run-id>/tasks.json` — Authoritative machine state (`runId`, `specSha256`, `baseBranch`, `currentWave`, `budget`, `tasks[]` with `id`, `wave`, `title`, optional `subject`, optional `description`, `dependsOn`, `ownedPaths`, `status`, `attempts`, `failureHashes`, `commitSha`). `subject` is a short Conventional Commit subject for the worker commit, for example `fix(verify): kill tier1 process group on timeout`. `description` holds longer worker instructions so that `title` stays short; `buildWorkerPrompt` (`src/actions/wave.ts`) adds it under the title as `Description:` when it is not blank. The `task` action `add` and `set` accept `description` and `subject`. Old `tasks.json` files without these fields still parse. A task can also have an optional `savedRef` (see [Saved worker refs](#saved-worker-refs)).
  * **Plan-time protected-path rule.** A task must not own a path that the protected-path guard rejects. `task` (every op, including `list`, which validates a hand-written `tasks.json`) and `wave` (before any worker starts) fail when an `ownedPaths` entry matches a `guards.protectedPaths` glob, or when a glob entry (for example `.github/**` or `**`) covers a protected pattern's static prefix (`findProtectedOwnedPaths`, `src/guards/circuit-breaker.ts`). The error names the task id, the owned path, the protected pattern, and the fix. A rejected `add`/`set` does not change `tasks.json`. loopsync never drops the path silently. Entries like `src/**` stay valid with the default protected paths.
  * `.loopsync/runs/<run-id>/state.json` — Run state. `baseBranch` is always a local branch name. When `start` gets a commit SHA as base, it records the current branch of the main checkout if that branch contains the SHA, else `project.defaultBranch` if it contains the SHA, and keeps the original SHA in the optional `baseRef` field; the worktree still starts from the SHA. `start` fails when no such branch exists. `land` and `clean` resolve an old run's `baseBranch` that is a SHA the same way (`resolveBaseBranch`, `src/git/base-branch.ts`).
  * **Worker commit message** (`buildWorkerCommitMessage`, `src/git/commit-message.ts`). `wave` commits each worker's changes with a one-line Conventional Commit subject `<type>[(scope)][!]: <description>` of at most 72 characters, with a non-empty description and no trailing space. The source text is `subject` when it is set and not blank; a blank (empty or whitespace-only) `subject` is ignored and `title` is used. Newlines and runs of whitespace become one space. If the source text already starts with a Conventional prefix (`type: ` or `type(scope)!: `, type one of `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `perf`, `build`, `ci`, `style`, `revert`), that prefix is kept. Otherwise the subject is `<type>: <text>`, where type is `fix` when the text starts with `fix`, `review fix`, or `bug`, `docs` for `doc`/`docs`, `test` for `test`/`tests` (case-insensitive), and else `feat`. Only the description is truncated, at a word boundary; when its first word is longer than the room left, that word is hard-cut to fit. The prefix is never cut (a scope that leaves fewer than 8 characters for the description is dropped). When the description is empty (whitespace-only title, or a prefix with nothing after it), it falls back to `task <taskId>`, for example `feat: task T1`. The body is the full task title, then the trailers `Loopsync-Run: <runId>`, `Loopsync-Task: <taskId>`, and `Loopsync-Attempt: <n>`.
  * `.loopsync/runs/<run-id>/EXECUTION.md` — Human-readable projection rendered from `tasks.json`.
  * `.loopsync/runs/<run-id>/receipts/<sha>.json` — Verification receipt binding commit SHA to drift status, Tier 1 exit codes, and log paths.
  * `.loopsync/runs/<run-id>/logs/` — Full raw disk spillover logs.
  * `.loopsync/runs/<run-id>/telemetry/<taskId>-a<attempt>.settings.json` — Per-attempt Claude Code hooks settings file (mode 0600). See [Telemetry](#telemetry).
  * `.loopsync/worktrees/<run-id>/` — Isolated git worktrees.
  * `.loopsync/telemetry/<run-id>/` — Local telemetry streams and run-state snapshot. `clean` never deletes it. See [Telemetry](#telemetry).

### Declarative `loopsync.json` Schema
```json
{
  "$schema": "https://loopsync.dev/schemas/loopsync.v1.json",
  "version": 1,
  "project": {
    "defaultBranch": "main",
    "adapter": "./.loopsync/custom-adapter.ts",
    "baselinePath": ".loopsync/baseline.json"
  },
  "guards": {
    "protectedPaths": [".github/workflows/**", "infra/terraform/**", "**/migrations/**", "loopsync.json", "INVARIANTS.md"],
    "lockfiles": ["pnpm-lock.yaml", "package-lock.json", "Cargo.lock", "uv.lock"],
    "maxDiffFiles": 40,
    "maxDiffLines": 2500
  },
  "verification": {
    "tier1": [
      { "id": "lint", "cmd": "pnpm lint", "timeoutSec": 120, "required": true },
      { "id": "typecheck", "cmd": "pnpm typecheck", "timeoutSec": 180, "required": true },
      {
        "id": "test",
        "cmd": "pnpm test --run",
        "quick": "pnpm exec vitest related --run {changedFiles}",
        "timeoutSec": 300,
        "required": true
      }
    ]
  },
  "circuitBreakers": {
    "maxWaveRetries": 3,
    "identicalFailureAbortCount": 3,
    "maxTurnsPerTask": 25,
    "maxTaskWallClockSec": 900,
    "maxRunWallClockSec": 3600,
    "maxRunUsd": 15.0,
    "toolOutputMaxChars": 4000
  },
  "harness": {
    "model": "claude-sonnet-5-5"
  },
  "telemetry": {
    "enabled": true,
    "content": false,
    "export": { "endpoint": "https://collector.example.com", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

Config keys added for telemetry (schema in `src/adapters/detector.ts`):

| Key | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `harness.model` | non-empty string | unset | `wave` passes it to every worker. The Claude Code argv gets `--model <value>`. When unset, the argv has no `--model` and the harness default model is used. |
| `telemetry.enabled` | boolean | `true` | `false` makes every telemetry write a no-op, including the snapshot. |
| `telemetry.content` | boolean | `false` | Record content, not only metadata: full hook payloads in `hooks.jsonl`, permission-denial tool inputs in `attempt.metrics`, copied transcripts, and the `OTEL_LOG_USER_PROMPTS`/`OTEL_LOG_TOOL_DETAILS`/`OTEL_LOG_TOOL_CONTENT` worker env. This repo sets `true`. |
| `telemetry.export.endpoint` | URL | unset | OTLP export base URL. The receiver forwards each accepted OTLP body to `<endpoint>/v1/<signal>`. Nothing leaves the machine unless this is set. |
| `telemetry.export.headers` | `Record<string, string>` | unset | Headers sent with each export request. |

The `telemetry` section itself is optional and defaults to `{ enabled: true, content: false }`.

Config keys for flaky checks and the diff-size warning (schema in `src/adapters/detector.ts`):

| Key | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `verification.tier1Retries` | integer 0-3 | `1` | Reruns of a failed Tier 1 check before it counts as failed. A timed-out run is never rerun. `0` keeps the old behavior (one run). |
| `verification.tier1[].retries` | integer 0-3 | unset | Per-check override of `verification.tier1Retries`. |
| `guards.diffWarnRatio` | number, > 0 and <= 1 | `0.8` | `verify` adds a warning when the run diff reaches this fraction of `guards.maxDiffLines` or `guards.maxDiffFiles`. |
| `verification.tier1[].quick` | string | unset | Faster command for quick-mode verify. `{changedFiles}` becomes the changed files as POSIX single-quoted shell arguments. A check without `quick` always runs `cmd`. |
| `verification.quickFullSuitePatterns` | string[] (globs) | lockfiles, `**/package.json`, `**/tsconfig*.json`, `**/vitest.config.*`, `**/vite.config.*`, `**/jest.config.*`, `loopsync.json`, `loopsync.yaml`, `**/test/setup/**`, `**/pyproject.toml`, `**/Cargo.toml`, `**/go.mod`, `Makefile` | A changed file that matches one of these makes quick-mode checks run their full `cmd`. |

### Tier 1 retries, ANSI handling, and the diff-size warning

* **Retries.** `runTier1Check` (`src/verify/tier1.ts`) reruns a failed, not timed-out check up to `retries` times (`check.retries`, else `verification.tier1Retries`). The check passes when a rerun passes. The result has `attempts` (one entry per run: `exitCode`, `passed`, `durationMs`, `failureHash`, `fullLogPath` (the redacted, ANSI-free log of that run; a rerun writes `<checkId>-<stamp>-a<n>.log`), and `timedOut` when set) and `flaky: true` when a failed run was followed by a passing run. The `verify.check` event records `attempts` and `flaky`.
* **No color, no ANSI.** Tier 1 checks run with `NO_COLOR=1` and `FORCE_COLOR=0` (and `CI=true`) in env; `check.env` can override them. `stripAnsi` removes ANSI escape sequences from captured output before redaction, log writing, truncation, excerpt extraction, and failure hashing, so color codes never change a `failureHash`.
* **Diff-size warning.** `checkDiffGuard` (`src/guards/circuit-breaker.ts`) returns `warnings` when the run diff is at or above `guards.diffWarnRatio` of a size limit but not over it. Each warning names the current and max values. `verify` adds them to its result `warnings`, and `wave` adds the candidate verify warnings to its own `warnings`. The over-limit violation names the run base SHA, says that the limit counts the whole run diff (not only the last change), and tells the user how to continue: land the verified work and start a new run for the rest, or raise `guards.maxDiffLines` / `guards.maxDiffFiles` in `loopsync.json`.

### Quick Tier 1 checks

* **Mode.** `verify` takes an optional `mode: "quick" | "full"`. The action default is `"full"`, or `"quick"` when `LOOPSYNC_WORKER=1` (set for every worker process) and no mode is given. The in-wave candidate verify passes `"quick"`. `land`, the `loops` run-level verify, `init`, and `baseline` always run full checks.
* **Changed files** (`src/verify/quick.ts`): `git diff --name-only --no-renames <base>` (committed, staged, and unstaged changes against the run `baseSha`, else the verify base fallback) plus `git ls-files --others --exclude-standard` (untracked files), run in the verify cwd. Paths under `.loopsync/` are ignored. The list is deduplicated and sorted.
* **Per check in quick mode.** A check with `quick` runs it with `{changedFiles}` replaced by the files as POSIX single-quoted arguments (`'` becomes `'\''`). It runs the full `cmd` instead when no files changed, a changed file matches `verification.quickFullSuitePatterns`, a changed path no longer exists in the worktree (deleted), or more than 200 files changed. A check without `quick` always runs `cmd`. Retries, baseline subtraction, and truncation are the same for whichever command runs.
* **Record.** Each Tier 1 result (and receipt entry) has `mode` (`"quick"` or `"full"`), `changedFileCount` (quick only), and `fullReason` when the full `cmd` ran: `mode-full`, `no-quick`, `no-changes`, `full-suite-pattern`, `deleted-file`, or `too-many-files`. The receipt has a top-level `mode`: `"quick"` when any check ran quick, else `"full"`. A receipt without `mode` counts as full.
* **Land guarantee.** `land` never lands on quick checks alone. When the passing receipt for HEAD has any quick-mode check and no rebase is needed, `land` runs a full verify with the run `baseSha` first and lands nothing when it fails. After a rebase, the post-rebase verify is always full.
* **Detection.** `loopsync init` adds `quick` to the Node `test` check only when `vitest` is in `dependencies` or `devDependencies` and the `test` script runs vitest: `npx vitest related --run {changedFiles}` (npm), `pnpm exec vitest ...`, `yarn vitest ...`, or `bunx vitest ...`.

### Saved worker refs

Before `wave` deletes a worker branch, it keeps any worker commits at `refs/loopsync/<runId>/<taskId>/a<n>[-N]`. loopsync never overwrites an existing ref: when `a<n>` already points at other commits, it uses the first free `a<n>-2`, `a<n>-3`, ... (a ref that already points at the same commit is reused). When a worker's commits passed inspection but the candidate was reset (the candidate verify failed, or another task of the wave failed), `tasks.json` stores that ref on the task as `savedRef`. The next attempt of the task cherry-picks the saved commits (`--no-commit`) onto its new worker branch before the worker starts, and the worker prompt says so. On a cherry-pick conflict, loopsync aborts the cherry-pick, starts the worker from a clean branch, and names the ref in the prompt. Commits of a worker that a guard rejected (for example for protected paths) are kept on the ref but never reused automatically. A task that completes loses its `savedRef`. `clean` and `land` delete `refs/loopsync/<runId>/*`.

### Telemetry
loopsync records local, schema-versioned JSONL so that later runs can measure and improve loopsync. The code is in `src/telemetry/` (`paths.ts`, `writer.ts`, `index.ts`; Claude capture: `claude-stream.ts`, `receiver.ts`, `claude-config.ts`, `transcripts.ts`).

**Directory.** All telemetry for a run is in `.loopsync/telemetry/<runId>/`, not in `.loopsync/runs/<runId>/`, because `clean` deletes the run directory and failed runs are the most useful data. `runId` must match `[A-Za-z0-9._-]+`.

**Streams.** One file per stream, one JSON object per line:

* `events.jsonl` — loopsync actions (`emitEvent`).
* `outcomes.jsonl` — labels (`emitOutcome`).
* `attempts.jsonl` — one `attempt.metrics` record per Claude worker attempt.
* `otel.jsonl` — flattened OTLP data from Claude workers (`otel.metric`, `otel.log`, `otel.span`).
* `hooks.jsonl` — one `hook` record per Claude Code hook call.

Other files in the same directory:

* `raw/w<wave>-<taskId>-a<attempt>.stream.jsonl` — the worker stdout (Claude stream-json) of each Claude attempt, redacted, mode 0600. The combined stdout+stderr worker log in `.loopsync/runs/<runId>/logs/` does not change.
* `transcripts/<taskId>-a<attempt>-<sessionId>.jsonl` — redacted copies of Claude session transcripts (only with `telemetry.content: true`). A subagent transcript adds `-<transcript file name without .jsonl>`. Unsafe file-name characters become `_`.

**Snapshot.** Before `clean` removes a run directory, and when `land` succeeds, `snapshotRunForTelemetry` (`src/actions/clean.ts`) copies `SPEC.md`, `tasks.json`, `state.json`, `receipts/`, and `logs/` to `.loopsync/telemetry/<runId>/snapshot/`. Missing entries are skipped. It does nothing when `telemetry.enabled` is `false`.

**Repo registry.** `src/telemetry/registry.ts` keeps a machine-wide list of repos that use loopsync in `repos.json` in the loopsync home (`updateHome()`: `$LOOPSYNC_HOME` or `~/.local/share/loopsync`). Shape: `{ "schema": 1, "repos": [{ "root", "firstSeen", "lastSeen" }] }` (absolute main checkout root, ISO timestamps). `invokeAction` calls `registerRepo(ctx.repoRoot)` after every action (with or without a `runId`, `init` included). A repo is added once; later calls update only `lastSeen`. A path in `<root>/.loopsync/worktrees/<id>` or a linked git worktree resolves to the main checkout root. Repos with `telemetry.enabled: false` are not added. The file is written atomically (temp file + rename) with mode 0600. A registry failure never throws and never changes the action result; a corrupt or invalid file is replaced with a fresh registry, not merged. `readRegistry(env)` reads it.

**Common fields.** Every record starts with these fields. The context sets the optional fields when they are known; a record's own fields can override them, but never `schema`, `ts`, `runId`, or `kind`.

| Field | Type | Notes |
| :--- | :--- | :--- |
| `schema` | `1` | `TELEMETRY_SCHEMA_VERSION` |
| `ts` | string | ISO 8601 time of the write |
| `runId` | string | |
| `kind` | string | Record kind (see below) |
| `taskId` | string, optional | |
| `attempt` | number, optional | 1-based (`task.attempts + 1`) |
| `wave` | number, optional | |
| `gitSha` | string, optional | |

**Event kinds (`events.jsonl`).**

| Kind | Emitted by | Fields |
| :--- | :--- | :--- |
| `action.call` | `invokeAction` (`src/actions/define-action.ts`), for every registry action when the input or context has a `runId` | `action`, `surface` (`cli` or `mcp`), `durationMs`, `ok`, `errorName` (on error only) |
| `wave.start` | `wave` | `harness`, `model` (or `null`), `taskIds`, `taskCount` (number of tasks in the wave), `attempts` (task id to the attempt number of this wave, `task.attempts + 1`), `maxWorkers` |
| `wave.end` | `wave` | `harness`, `model`, `taskIds`, `status`, `passed`, `counts` (`completed`, `failed`, `blocked`, `skipped`), `durationMs`, `abortReason` (when set), `exportErrors` (only for harness `claude` with telemetry on). On an unexpected error: `status: "error"`, `passed: false`, `errorName`, no `counts`. `gitSha` is the verified candidate SHA when verify ran. |
| `attempt.start` | `wave`, per worker | `harness`, `model`, `timeoutSec` |
| `attempt.end` | `wave`, per worker | `exitCode` (or `null`), `timedOut`, `durationMs`, `outcome` (`passed`, `failed`, `launch_failed`), `failureHash` (on failure) |
| `guard.trip` | `wave` worker inspection; `verify` | `guard`, `paths`. Wave guards: `dirty`, `no_change`, `owned_path`, `protected_path`, `pushed` (`paths` is the branch). Verify guards: `drift` (adds `targetRef`), `protected_path`, `diff_size` (adds `totalFiles`, `totalLines`, `violations`). |
| `redaction` | worker logs (`where: "worker.log"`), verify logs (`where: "verify.log.<checkId>"`), copied transcripts (`where: "telemetry.transcript"`), and the telemetry writer itself (`where: "telemetry.<stream>.<kind>"`) | `where`, `count`. Written only when `count > 0`. |
| `telemetry.degraded` | `wave`, harness `claude` | `reason`, `error`. `receiver_bind_failed`: the receiver did not start, so no worker of the wave gets the OTLP env or `--settings`. `settings_write_failed`: that one attempt runs without them. |
| `transcript.missing` | `wave`, after a Claude attempt with `telemetry.content: true` | `source` (`transcript_path` or `agent_transcript_path`), `sessionId` (or `null`), `path`, `code` (errno code or `null`). The attempt result does not change. |
| `transcript.rejected` | `wave`, after a Claude attempt with `telemetry.content: true` | `source`, `sessionId` (or `null`), `path`, `reason`. The real path of the transcript is outside the Claude projects directories, so loopsync did not copy it. The attempt result does not change. |
| `retry` | `wave` failure handling | `failureHash`, `nextAttempt`, `maxRetries` |
| `circuit.abort` | `wave` | `reason`: `identical_failure_hash` or `max_retries` (adds `failureHash` or `attempts`, and `maxRetries`), or `deadline` (adds `maxRunWallClockSec`, `taskIds`) |
| `verify.check` | `verify`, per Tier 1 check | `checkId`, `required`, `durationMs`, `exitCode`, `passed`, `passedWithBaseline`, `failureHash` (or `null`), `attempts` (each run: `exitCode`, `passed`, `durationMs`, `failureHash`, `fullLogPath`), `flaky`, `mode` (`quick` or `full`), `changedFileCount` (or `null`), `fullReason` (or `null`) |
| `judge.verdict` | `verify`, when Tier 3 runs | `mode`, `model`, `verdict`, `confidence`, `latencyMs`, `estimatedCostUsd`, `criteria` |
| `receipt.written` | `verify` | `sha`, `passed` |
| `pr.open` | `pr` | `pr`, `url`, `created`, `branch`, `base`, `sha` |
| `land` | `land` | `landedSha`, `baseBranch`, `rebased`, `verifyPassed` (when verify ran), `allowIncompleteTasks: true` and `incompleteTasks` (task ids) when the incomplete-task override was used |
| `clean` | `clean` | `force`, `keptRunDirectory`, `removed`, `kept`, `warnings` (counts) |
| `ci.result` | `ci` | `conclusion` (`pending` when not final), `pr`, `sha`, `branch`, `runs`, `failed`, `infra`, `reruns` |

**Outcome kinds (`outcomes.jsonl`).**

| Kind | Emitted by | Fields |
| :--- | :--- | :--- |
| `review` | `land` | `passed`, `reviewer`, `summary` |
| `land` | `land` | `landedSha`, `baseBranch` |
| `ci` | `ci`, only for a final conclusion | `conclusion`, `pr`, `sha` |
| `judge_label` | `judge-label`; `land` when it labels Tier 3 records | `label`, `source`, `sha` (when given), `labeled`. From `land`: `label: "pass"`, `source: "human"`, `sha` is the landed SHA. |
| `reverted` | `stats` revert check | `landedSha`, `revertSha` (the commit whose message contains `This reverts commit <landedSha>`), `ref` (default branch, else `HEAD`). At most one per landed SHA. |

**Claude worker capture.** Only for `wave` with harness `claude` and `telemetry.enabled` not `false`. The frozen harnesses (Codex, Pi, OpenCode) get no telemetry argv or env.

* *Stream.* `launchHarness` (`src/harnesses/launch.ts`) keeps stdout apart from the combined log and returns it redacted in `HarnessResult.stdout`. After each attempt, `wave` writes it to `raw/` and appends one `attempt.metrics` record to `attempts.jsonl`, from `parseClaudeStream` (`claude-stream.ts`).
* *Receiver.* `wave` starts one in-process `node:http` receiver (`startTelemetryReceiver`, `receiver.ts`) per wave on `127.0.0.1:0` with a random token (32 random bytes, hex). It closes in a `finally` block, also when the wave fails. Routes, all `POST`: `/v1/metrics`, `/v1/logs`, `/v1/traces` (OTLP `http/json`; a non-JSON `content-type` gets 415; answer `200` with body `{}`) and `/hook/<taskId>/<attempt>` (answer `200` with an empty body, so the hook never makes a decision). Every request needs header `x-loopsync-token: <token>`, else 401. Bodies over 8 MiB get 413. Invalid JSON gets 400, an unknown path 404, another method 405. A request body that is not complete within 10 s gets 408, and the receiver closes its socket. `close()` closes idle connections at once, all connections after 1 s, and always settles within 15 s, also when a client stalls mid-body or an export forward hangs. The receiver remembers at most 64 transcript paths per task and attempt; it ignores later new paths. Before `attempt.metrics` and at wave end, `wave` waits for the receiver to finish pending writes.
* *Worker env* (`buildClaudeTelemetryEnv`, `claude-config.ts`). Set through `HarnessCommand.env`, never argv: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_TRACES_EXPORTER=otlp`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_ENDPOINT=<receiver URL>`, `OTEL_EXPORTER_OTLP_HEADERS=x-loopsync-token=<token>`, `OTEL_METRIC_EXPORT_INTERVAL=5000`, `OTEL_LOGS_EXPORT_INTERVAL=1000`, `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=5000`, `LOOPSYNC_TELEMETRY_TOKEN=<token>`, and `OTEL_RESOURCE_ATTRIBUTES=loopsync.run_id=…,loopsync.task_id=…,loopsync.attempt=…,loopsync.wave=…` (values percent-encoded). Only with `telemetry.content: true`: `OTEL_LOG_USER_PROMPTS=1`, `OTEL_LOG_TOOL_DETAILS=1`, `OTEL_LOG_TOOL_CONTENT=1`.
* *Hooks settings file* (`writeClaudeTelemetrySettings`). `.loopsync/runs/<runId>/telemetry/<taskId>-a<attempt>.settings.json`, mode 0600, passed as `--settings <path>` with and without `inheritUserSettings`. loopsync never passes `--bare`. For each of SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, PermissionDenied, Stop, StopFailure, SubagentStart, SubagentStop, PreCompact, PostCompact, Notification, SessionEnd it defines one hook `{ "type": "http", "url": "<receiver URL>/hook/<taskId>/<attempt>", "timeout": 5, "headers": { "x-loopsync-token": "$LOOPSYNC_TELEMETRY_TOKEN" }, "allowedEnvVars": ["LOOPSYNC_TELEMETRY_TOKEN"], "onFailure": "continue" }`. The file holds only the env reference, never the token. The `wave` dry-run plan shows the settings path, never the token. Claude Code does not send the SessionStart hook in `-p` (print) mode, which workers use, so `hooks.jsonl` usually has no `SessionStart` record; do not use it to count sessions.
* *Transcripts* (`copyTranscripts`, `transcripts.ts`). The receiver remembers each `transcript_path` and `agent_transcript_path` seen in the hooks of a task attempt. With `telemetry.content: true`, after the worker exits, `wave` copies each file, redacted, to `transcripts/`. loopsync copies a file only when its resolved real path (symlinks followed) is inside `$CLAUDE_CONFIG_DIR/projects` (when the variable is set) or `~/.claude/projects`. Otherwise it writes `transcript.rejected` and skips the file. A file that cannot be read writes `transcript.missing`.
* *Export.* With `telemetry.export.endpoint` set, the receiver forwards each accepted OTLP body, with identity attributes always hashed (see *Identity attributes*) and otherwise unchanged, to `<endpoint>/v1/<signal>` with `content-type: application/json` and `telemetry.export.headers`, 5 s timeout, no retry. A non-2xx answer or a network error adds 1 to `exportErrors` in `wave.end`. Hook payloads are never exported. Without an endpoint the receiver sends no request.
* *Identity attributes* (`src/telemetry/identity.ts`). The OTel attribute keys `user.email`, `user.account_uuid`, `user.id`, and `organization.id` identify a person or account. Their values are replaced by `hmac-sha256:<first 16 hex chars>` of the HMAC-SHA256 keyed with a per-repo salt in `.loopsync/telemetry/identity-salt` (32 random bytes, created once on first use with mode 0600, then reused; a salt of the wrong size is an error). The same input always gives the same hash in one repo. The rule covers resource, scope, data point, log, span, event, link, and exemplar attributes of metrics, logs, and spans. The body forwarded to `telemetry.export.endpoint` always has these values hashed. `otel.jsonl` stores them raw only with `telemetry.content: true`, else hashed the same way. No other attribute changes.
* *Degraded mode.* If the receiver cannot bind, `wave` writes `telemetry.degraded` and runs the workers without the OTLP env and `--settings`. The stream capture (`raw/`, `attempt.metrics`) still runs.

**Attempt record (`attempts.jsonl`, kind `attempt.metrics`).** Fields: `sessionId` (from the `result` message, else the first `session_id` in the stream, else `null`), `subtype` (`"missing"` when the stream has no `result` message; the last `result` message wins), `isError`, `numTurns`, `durationMs`, `durationApiMs`, `totalCostUsd` (each `null` when absent), `usage` (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`; 0 when absent), `modelUsage` (or `null`), `cacheHitRate` (`cacheReadTokens / (inputTokens + cacheReadTokens + cacheCreationTokens)`, `null` when the sum is 0), `permissionDenials` (`[{ toolName, count }]`; adds `toolInputs` only with `telemetry.content: true`), `parseErrors` (non-empty lines that are not a JSON object).

**OTLP records (`otel.jsonl`).** `taskId`, `attempt`, and `wave` come from the `loopsync.task_id`, `loopsync.attempt`, and `loopsync.wave` resource attributes.

| Kind | One record per | Fields |
| :--- | :--- | :--- |
| `otel.metric` | data point (`sum`, `gauge`, `histogram`, `exponentialHistogram`, `summary`) | `name`, `metricType`, `value` (`asDouble`, `asInt`, or `sum`; else `null`), `attributes`, `resource`, and when present `unit`, `scope`, `count`, `timeUnixNano` |
| `otel.log` | log record | `name` (`eventName`, else attribute `event.name`, else a string body, else `null`), `value` (the body), `attributes`, `resource`, and when present `scope`, `severity`, `timeUnixNano` |
| `otel.span` | span | `name`, `value` (duration in ms, or `null`), `attributes`, `resource`, `traceId`, `spanId`, and when present `parentSpanId`, `scope`, `status` |

**Hook records (`hooks.jsonl`, kind `hook`).** `taskId` and `attempt` come from the hook URL. Fields: `event` (`hook_event_name`), `sessionId`, `toolName`, `toolUseId`, `filePaths` (`file_path`, `path`, `notebook_path` from `tool_input`), `inputDigest` (sha256 hex of the JSON `tool_input`, or of the whole payload when there is no `tool_input`), `inputBytes`, `durationMs`, `error`, `permissionMode` (each `null` when absent). Only with `telemetry.content: true`: `payload` (the full hook input).

**Privacy and safety defaults.**

* Metadata is on (`telemetry.enabled: true`). Content is off (`telemetry.content: false`). Content (hook payloads, denial tool inputs, transcripts, OTel prompt and tool content) is recorded only with `telemetry.content: true`.
* Every string in every record passes through `redactSecretsCounted` (`src/guards/circuit-breaker.ts`) before the write. A `redaction` event records the count. Raw stream files and transcript copies are redacted too.
* The receiver token is random per wave and lives only in the worker env. It never appears in argv, logs, settings files, or dry-run output. Before any write, `launchHarness` replaces the token value (`LOOPSYNC_TELEMETRY_TOKEN`) with `[REDACTED:telemetry-token]` and the full `OTEL_EXPORTER_OTLP_HEADERS` value with `[REDACTED:otlp-headers]` in worker stdout, the combined worker log, and so the raw stream file, also when a worker prints its env. These replacements count in the `worker.log` `redaction` event.
* OTel identity attributes (`user.email`, `user.account_uuid`, `user.id`, `organization.id`) are stored as `hmac-sha256:<16 hex>` unless `telemetry.content: true`, and are always hashed in exported bodies.
* Nothing leaves the machine unless `telemetry.export.endpoint` is set. The receiver listens on `127.0.0.1` only.
* Telemetry never throws into the caller and never changes an action, wave, or verify result. A bad `runId`, an unserializable value, or an I/O error drops the record. Appends to one file are serialized, so parallel writes never interleave.

**Analysis (`report`, `stats`).** Two registry actions (CLI and MCP) read the telemetry back. The library is `src/telemetry/analysis/`; the actions are `src/actions/report.ts` and `src/actions/stats.ts`. Readers never throw on bad data: they skip malformed lines and records with `schema` > 1 and count them in `skipped`.

* `loopsync report --run-id <id>` (`runId`) reads `.loopsync/telemetry/<runId>/` and its `snapshot/tasks.json`. It returns `totals` (`costUsd`, `wallMs`, `agentMs`, `verifyMs`, `tokens` by type, `cacheHitRate`), `tasks` (per task: `attempts`, `outcome`, `costUsd`, `turns`, `failureHashes`), `retries`, `toolCalls` and `toolDenials` by tool, `guardTrips` by guard, `topFailureHashes`, `apiErrors`, `missing` (absent streams), and `skipped`.
* `loopsync stats [--since <ISO date>] [--limit <n>]` reads every `.loopsync/telemetry/*/` and returns `runs`, `tasks`, `passAt1` (tasks that passed on attempt 1 / all tasks), `retryDistribution`, `totalCostUsd`, `costPerPassedTaskUsd`, the top 10 failure hashes, `toolDenials`, `landed`, `reverted`, and `skipped`. It also runs the revert check: for each `land` outcome, when the default branch (or the land's `baseBranch`) has a commit whose message contains `This reverts commit <landedSha>`, it appends one `reverted` outcome to that run (idempotent). It accepts only a 7-40 character hex SHA after `This reverts commit`, and the result lists in `newlyReverted` only the outcomes it actually wrote (none when writing is disabled).
* `loopsync report --run-id <id> --repo <absolute path>` (`repo`, optional) reports a run in another repo. The path is normalized to its main checkout root and must be in the machine-wide repo registry (`<loopsync home>/repos.json`); otherwise the call fails with an error that names the path and says it is not registered.
* `loopsync stats --scope all` (`scope: "repo" | "all"`, default `"repo"`). `"repo"` reads only this repo, and the output is unchanged. `"all"` reads every registered repo in place (no copy). A registered repo whose root or `.loopsync/telemetry/` no longer exists is skipped and listed in `missingRepos`. Runs are keyed by (repo root, `runId`), so the same `runId` in two repos counts twice. `since` and `limit` apply to the merged run list of all repos. The revert check runs git in each repo's own root and appends `reverted` outcomes to that repo's telemetry (not when that repo has `telemetry.enabled: false`); `newlyReverted` entries add `repoRoot`. The result has the same totals plus `repos` (per repo: `root`, `runs`, `passAt1`, `costUsd`, `landed`, `reverted`) and `missingRepos`; the CLI table adds a per-repo table.
* Without `--json` the CLI prints a short table (`markdown` field of the result).

**Known limits.**

* Claude Code does not send the SessionStart hook in `-p` mode, so a worker attempt can have hook records without a `SessionStart` record.
* An open MCP server keeps running the old loopsync version after `update` until its session restarts. Restart the Claude Code session (or the MCP server) to use the new version; the CLI uses the new version at once.

### Core TypeScript Interfaces (`src/adapters/types.ts`)
```typescript
export interface TruncatedCommandResult {
  readonly id: string;
  readonly command: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly passed: boolean;
  readonly truncated: boolean;
  readonly originalLines: number;
  readonly originalChars: number;
  readonly headTailExcerpt: string;
  readonly fullLogPath: string;
  readonly failureHash?: string;
}

export interface AdapterContext {
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly changedFiles: readonly string[];
  readonly artifactDir: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ProjectAdapter {
  readonly name: string;
  detect(repoRoot: string): Promise<number>;
  validate(ctx: AdapterContext): Promise<TruncatedCommandResult[]>;
  test(ctx: AdapterContext, scope: "affected" | "full"): Promise<TruncatedCommandResult[]>;
  build?(ctx: AdapterContext): Promise<TruncatedCommandResult>;
}
```

---

## 4. Starter Code (Weekend MVP Foundation)

Use these five starter modules as the exact foundation for the repository.

### `package.json`
```json
{
  "name": "loopsync",
  "version": "0.1.0",
  "type": "module",
  "bin": {
    "loopsync": "./dist/bin/loopsync.js",
    "loopsync-mcp": "./dist/bin/loopsync-mcp.js"
  },
  "scripts": {
    "dev": "tsx src/bin/loopsync.ts",
    "dev:mcp": "tsx src/bin/loopsync-mcp.ts",
    "typecheck": "tsc --noEmit",
    "build": "tsc",
    "test": "vitest run"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.12.0",
    "yaml": "^2.7.0",
    "zod": "^3.24.0"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "tsx": "^4.19.0",
    "typescript": "^5.8.0",
    "vitest": "^3.1.0"
  }
}
```

### `src/actions/define-action.ts`
```typescript
import { z, ZodTypeAny } from "zod";

export interface ActionContext {
  repoRoot: string;
  runId?: string;
  signal?: AbortSignal;
}

export interface ActionDefinition<TInput extends ZodTypeAny, TOutput> {
  name: string;
  description: string;
  inputSchema: TInput;
  handler: (input: z.infer<TInput>, ctx: ActionContext) => Promise<TOutput>;
}

export function defineAction<TInput extends ZodTypeAny, TOutput>(
  def: ActionDefinition<TInput, TOutput>
): ActionDefinition<TInput, TOutput> {
  return def;
}
```

### `src/adapters/detector.ts`
```typescript
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Tier1Check {
  id: string;
  cmd: string;
  timeoutSec: number;
  required: boolean;
}

export interface DetectedProject {
  ecosystem: "node" | "python" | "rust" | "go" | "make" | "custom";
  packageManager?: string;
  checks: Tier1Check[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function detectProject(repoRoot: string): Promise<DetectedProject> {
  const configPath = join(repoRoot, "loopsync.json");
  if (await exists(configPath)) {
    const cfg = JSON.parse(await readFile(configPath, "utf8"));
    if (cfg.verification?.tier1?.length) {
      return { ecosystem: "custom", checks: cfg.verification.tier1 };
    }
  }

  const pkgPath = join(repoRoot, "package.json");
  if (await exists(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    const scripts = pkg.scripts ?? {};
    const pm = (await exists(join(repoRoot, "pnpm-lock.yaml")))
      ? "pnpm"
      : (await exists(join(repoRoot, "bun.lock"))) || (await exists(join(repoRoot, "bun.lockb")))
        ? "bun"
        : (await exists(join(repoRoot, "yarn.lock")))
          ? "yarn"
          : "npm run";

    const checks: Tier1Check[] = [];
    for (const [id, scriptName] of [
      ["format", "format:check"],
      ["lint", "lint"],
      ["typecheck", "typecheck"],
      ["test", "test"],
      ["build", "build"],
    ] as const) {
      if (scripts[scriptName]) {
        checks.push({ id, cmd: `${pm} ${scriptName}`, timeoutSec: 180, required: true });
      }
    }
    return { ecosystem: "node", packageManager: pm, checks };
  }

  if (await exists(join(repoRoot, "pyproject.toml"))) {
    const prefix = (await exists(join(repoRoot, "uv.lock"))) ? "uv run " : "";
    return {
      ecosystem: "python",
      packageManager: prefix ? "uv" : "python",
      checks: [
        { id: "lint", cmd: `${prefix}ruff check .`, timeoutSec: 120, required: true },
        { id: "test", cmd: `${prefix}pytest -q`, timeoutSec: 300, required: true },
      ],
    };
  }

  if (await exists(join(repoRoot, "Cargo.toml"))) {
    return {
      ecosystem: "rust",
      packageManager: "cargo",
      checks: [
        { id: "lint", cmd: "cargo clippy --all-targets -- -D warnings", timeoutSec: 180, required: true },
        { id: "test", cmd: "cargo test", timeoutSec: 300, required: true },
      ],
    };
  }

  if (await exists(join(repoRoot, "go.mod"))) {
    return {
      ecosystem: "go",
      packageManager: "go",
      checks: [
        { id: "lint", cmd: "go vet ./...", timeoutSec: 120, required: true },
        { id: "test", cmd: "go test ./...", timeoutSec: 300, required: true },
      ],
    };
  }

  return {
    ecosystem: "make",
    packageManager: "make",
    checks: [{ id: "test", cmd: "make test", timeoutSec: 300, required: true }],
  };
}
```

### `src/verify/tier1.ts`

Process groups: on Linux and macOS each Tier 1 check runs in its own process group
(`detached: true`). On timeout loopsync sends SIGTERM, then SIGKILL after 500 ms, to the whole
group (`process.kill(-pid, sig)`), not only to the shell. After the shell exits (pass, fail, or
timeout) loopsync sends SIGKILL to the group, so no descendant (for example vitest fork workers)
survives the check. While checks run, a `process.on("exit")` handler kills their groups if
loopsync exits first. Kill errors (such as ESRCH) are ignored. On win32 only the shell is killed.

```typescript
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tier1Check } from "../adapters/detector.js";

export interface CommandResult {
  id: string;
  cmd: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  truncated: boolean;
  excerpt: string;
  fullLogPath: string;
  failureHash?: string;
}

function truncateLoudly(raw: string, fullLogPath: string, maxChars = 4000) {
  if (raw.length <= maxChars) {
    return { truncated: false, excerpt: raw };
  }
  const headSize = Math.floor(maxChars * 0.4);
  const tailSize = maxChars - headSize;
  const omittedChars = raw.length - maxChars;
  const omittedLines = raw.slice(headSize, raw.length - tailSize).split("\n").length;

  const excerpt = [
    raw.slice(0, headSize),
    `\n\n[... TRUNCATED ${omittedLines} lines / ${omittedChars} chars; full log saved to ${fullLogPath} ...]\n\n`,
    raw.slice(raw.length - tailSize),
  ].join("");

  return { truncated: true, excerpt };
}

function hashFailure(raw: string, cwd: string): string {
  const normalized = raw
    .replaceAll(cwd, "<WORKTREE>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.\dZ]*\b/g, "<TS>")
    .replace(/\b\d+ms\b/g, "<MS>")
    .trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export async function runTier1Check(
  check: Tier1Check,
  cwd: string,
  logDir: string,
  maxChars = 4000
): Promise<CommandResult> {
  await mkdir(logDir, { recursive: true });
  const fullLogPath = join(logDir, `${check.id}-${Date.now()}.log`);
  const start = Date.now();

  return new Promise((resolve) => {
    const child = spawn(check.cmd, { cwd, shell: true, env: process.env });
    const chunks: string[] = [];

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 500);
    }, check.timeoutSec * 1000);

    child.stdout.on("data", (d) => chunks.push(d.toString()));
    child.stderr.on("data", (d) => chunks.push(d.toString()));

    child.on("close", async (code) => {
      clearTimeout(timer);
      const raw = chunks.join("");
      await writeFile(fullLogPath, raw, "utf8");

      const exitCode = code ?? 1;
      const passed = exitCode === 0;
      const { truncated, excerpt } = truncateLoudly(raw, fullLogPath, maxChars);

      resolve({
        id: check.id,
        cmd: check.cmd,
        exitCode,
        passed,
        durationMs: Date.now() - start,
        truncated,
        excerpt,
        fullLogPath,
        failureHash: passed ? undefined : hashFailure(raw, cwd),
      });
    });
  });
}
```

### `src/git/drift.ts`
```typescript
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DriftReport {
  status: "clean" | "conflicted";
  treeOid?: string;
  conflictedFiles: string[];
}

export async function checkDrift(cwd: string, targetRef = "origin/main"): Promise<DriftReport> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["merge-tree", "--write-tree", "--no-messages", "--name-only", targetRef, "HEAD"],
      { cwd }
    );
    const treeOid = stdout.trim().split("\n")[0];
    return { status: "clean", treeOid, conflictedFiles: [] };
  } catch (err: any) {
    if (err.code === 1 && typeof err.stdout === "string") {
      const lines = err.stdout.trim().split("\n").filter(Boolean);
      return {
        status: "conflicted",
        treeOid: lines[0],
        conflictedFiles: lines.slice(1),
      };
    }
    throw err;
  }
}
```

---

## 5. Step-by-Step Build Instructions (Weekend MVP)

Execute these steps in order. After each step, run `npm run typecheck` and `npm test` to keep the repo green.

### Step 1: Bootstrap Project & Starter Files
1. Initialize the repo with `package.json` above and a strict ESM `tsconfig.json` (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"target": "ES2022"`, `"outDir": "dist"`, `"rootDir": "src"`, `"strict": true`).
2. Add `src/actions/define-action.ts`, `src/adapters/detector.ts`, `src/verify/tier1.ts`, `src/git/drift.ts`, and `src/adapters/types.ts`.
3. Add support for `loopsync.yaml` in `src/adapters/detector.ts` using the `yaml` package alongside `loopsync.json`.

### Step 2: Implement Circuit Breakers & Guards (`src/guards/circuit-breaker.ts`)
1. **3x Identical Failure-Hash Abort:** Given a task's `failureHashes[]` and a new `failureHash`, return `{ abort: true, reason }` if the last 3 hashes match.
2. **Protected-Path & Blast-Radius Diff Guard:** Run `git diff --numstat <baseSha>..HEAD`, match changed paths against `guards.protectedPaths` globs, and fail if any protected path is modified or if `maxDiffFiles` / `maxDiffLines` is exceeded. At `guards.diffWarnRatio` of a limit it returns a warning instead, and the over-limit message tells the user how to continue (see [Tier 1 retries, ANSI handling, and the diff-size warning](#tier-1-retries-ansi-handling-and-the-diff-size-warning)). When `land` rebases the run branch onto a moved base, it computes the new merge base (`git merge-base <target> HEAD` in the worktree), writes it as the run's `baseSha` in `state.json`, and re-verifies (full mode) with that `baseSha`, so the guard counts only the run's own changes. Without a rebase, `land` runs a full verify first when the HEAD receipt has any quick-mode check (see [Quick Tier 1 checks](#quick-tier-1-checks)).
3. **Secret Redactor:** Compile regexes for common tokens (`ghp_`, `gho_`, `sk-`, `AKIA`, `Bearer ` high-entropy strings) and expose `redactSecrets(text: string): string` used before writing logs, receipts, or `pr-body.md`.

### Step 3: Implement Worktree & GitHub Lifecycle (`src/git/worktree.ts`, `src/git/github.ts`)
1. **`worktree.ts`:**
   * `createWorktree(repoRoot, branchName, baseRef)`: fetches `origin/<default>`, creates `.loopsync/worktrees/<runId>`, configures `merge.conflictStyle zdiff3` and `rerere.enabled true`, and ensures `.loopsync/` is gitignored.
   * `assertInsideWorktree(cwd, expectedWorktreePath)`: verifies `git rev-parse --show-toplevel` matches `expectedWorktreePath`.
2. **`github.ts`:**
   * `checkAuthAndRepo(cwd)`: runs `gh auth status` and `gh repo view --json owner,name,defaultBranchRef`.
   * `assertNotCrossRepoPr(cwd, prNum)`: runs `gh pr view <prNum> --json isCrossRepository --jq .isCrossRepository` and throws exit code 40 if `true`.
   * `fetchIssue(cwd, issueNum)`: runs `gh issue view <issueNum> --json number,title,body,state,labels,comments,url`.
   * `publishDraftPr(cwd, opts)`: verifies non-empty `git branch --show-current`, runs `git push -u origin HEAD`, writes redacted Markdown (including `Closes #<N>` and the Verification Receipt table) to `.loopsync/runs/<id>/pr-body.md`, checks `gh pr list --head <branch> --state open`, and runs `gh pr create --draft --head <branch> --base <default> --title <title> --body-file <path>` (or `gh pr edit <prNum> --body-file <path>` if already open).

### Step 4: Implement State Store & Receipt Generator (`src/state/store.ts`)
1. Implement atomic JSON read/write helpers for `.loopsync/runs/<runId>/state.json`, `tasks.json`, and `receipts/<sha>.json`.
2. Implement `renderExecutionMd(tasksJson)` to project `tasks.json` into a clean human-readable `EXECUTION.md`.
3. Implement `renderReceiptMarkdown(receipt)` to generate the Markdown Verification Receipt table embedded in Draft PRs.

### Step 5: Wire Unified Actions, CLI, and MCP Server
1. Create Zod-validated actions in `src/actions/`:
   * `probe` (runs `detectProject` + git base metadata)
   * `start` (fetches issue, creates worktree, initializes `.loopsync/runs/<id>/`)
   * `verify` (runs Tier 1 checks + `checkDrift` + protected-path guard + writes receipt)
   * `drift` (runs `checkDrift`)
   * `pr` (requires a passing receipt for `HEAD`, then calls `publishDraftPr`)
   * `land` reads `tasks.json` and throws `LandGateError` when any task has status `failed`, `blocked`, `pending`, or `in_progress`. The error lists each task id and status and names the override. `completed` and `skipped` are fine, and a missing `tasks.json` is fine. With `allowIncompleteTasks: true` (CLI `--allow-incomplete-tasks`) land proceeds and its `land` telemetry event records `allowIncompleteTasks: true` and the incomplete task ids.
2. Export all actions from `src/actions/registry.ts`.
3. **`src/bin/loopsync.ts`:** Parse CLI subcommands (`loopsync probe`, `loopsync start --issue <N>`, `loopsync verify`, `loopsync drift`, `loopsync pr`), validate inputs with each action's Zod schema, execute the handler, and print structured output (or `--json`).
4. **`src/bin/loopsync-mcp.ts`:** Instantiate `@modelcontextprotocol/sdk` `McpServer` over `StdioServerTransport` and register every action in `registry.ts` automatically as an MCP tool.

### Step 6: Add Harness Launchers & Bundled Skills
1. **`src/harnesses/claude.ts`:** Generate a temporary `loopsync-mcp.json` pointing to `loopsync-mcp`, and launch `claude -p "<prompt>" --mcp-config <file> --permission-mode dontAsk --output-format stream-json --verbose --max-turns <N> --max-budget-usd <X>`.
2. **`src/harnesses/codex.ts`:** Launch `codex exec --sandbox workspace-write --json "<prompt>"` (or `--sandbox read-only` for planning).
3. **`bundled-skills/loopsync-spec/SKILL.md` & `bundled-skills/loopsync-loop/SKILL.md`:** Write concise, portable Agent Skills instructing the agent to produce `SPEC.md` + `tasks.json`, work one task at a time, call `loopsync verify` before committing, and never push directly.

### Step 7: Write Unit & Integration Tests (`vitest`)
Write tests covering:
* `detectProject` across fixture directories (`package.json` with pnpm/npm/bun, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, and `loopsync.json` override).
* `runTier1Check` loud truncation (verifying 40% head / 60% tail, truncation banner, full log spillover file, and normalized `failureHash` stability across timestamps).
* `checkDrift` on a temporary local git repo (both clean merge and conflicted merge cases).
* Circuit breaker 3x identical failure-hash abort and secret redactor.

### Weekend MVP Exit Criteria ("Done When")
- [ ] `npm run typecheck`, `npm run build`, and `npm test` all pass cleanly.
- [ ] `loopsync probe` and `loopsync verify` work identically via CLI and `loopsync-mcp`.
- [ ] Running `loopsync start --issue <N>` on a real GitHub repo creates an isolated worktree, runs verification with loud truncation on a deliberate failure, recovers on fix, and opens a Draft PR with an embedded Verification Receipt via `loopsync pr`.

---

## 6. Explicitly Deferred (Do NOT Build in MVP)

* **V1 (Next):** Parallel multi-worker wave fan-out with 5-second cache stagger, full GraphQL PR review thread ingestion (`-F pr=<N>`), CI failure log ingestion + single infra rerun, Pi and OpenCode harness adapters, `.loopsync/baseline.json` brownfield debt subtraction, `LOOPS.md` runner, and dynamic TypeScript `ProjectAdapter` plugin loading.
* **V2 (Later):** Tier 2 `@playwright/cli` ARIA snapshot diffing + `gh pr edit --attach`, System 1 log extraction / tool pruning (Cloudflare Cleric / Clef Flash), and Tier 3 Evidence Judge in shadow mode (`.loopsync/judge-eval.jsonl` + `loopsync judge-report`).