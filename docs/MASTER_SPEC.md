# LoopSync Software Factory — Master Agent Specification

> **Target Repo:** `masterwushi/loopsync` (TypeScript / Node 22+ / Vitest)
> **Primary Executor:** Claude Opus 5.5 (Orchestrator & Implementer)
> **Operating Mode:** OAuth-only, Subscription-first (**Claude Pro/Max**, **OpenCode Go**, **ChatGPT Plus/Pro OAuth**) running inside **T3 Code** across greenfield and brownfield repositories.
> **Working Rule:** Before editing any existing file in `src/`, read it in full first. Preserve existing action names, CLI ergonomics, and test suites unless explicitly superseded below.

## 1. Hard System Invariants

These rules are non-negotiable. Any implementation violating them is a build failure.

1. **OAuth-Only, Subscription-First (Zero Silent API Billing):**
   * Never pass `--bare` to `claude` (it disables OAuth subscription login).
   * Explicitly strip `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from all headless `claude` child environments, and strip `OPENAI_API_KEY` and `CODEX_API_KEY` from all `codex` child environments.
   * Never install or use Claude OAuth header-spoofing plugins (`pi-claude-oauth`, `pi-claude-subscription-connector`, etc.).
2. **Zero Global User Config Mutation:**
   * `loopsync` must **never** write to `~/.claude/settings.json`, `~/.claude.json`, `~/.pi/agent/`, or `~/.codex/config.toml`.
   * All LoopSync-managed global state lives exclusively under `~/.loopsync/`.
3. **Zero Native C++ Dependencies:**
   * Do **not** add `better-sqlite3` or any native addon to `package.json`.
   * Extend the existing atomic JSON + append-only `.jsonl` ledgers in `src/state/store.ts` (plus atomic lockfiles for `ui_lock` and `test_lock`). Defer `node:sqlite` unless telemetry shows multi-worker contention.
4. **No Double-Sandboxing:**
   * Apply `@anthropic-ai/sandbox-runtime` (`srt`) **only** to harnesses lacking a native OS sandbox (`pi`, `opencode`, raw shell test runners).
   * Never wrap `codex exec` inside `srt` (double-nested `bubblewrap` fails on Linux).
5. **Immutable Verification Policies:**
   * Workers must never weaken their own review rubrics, invariants, risk policies, or tests mid-run. Policy and rubric files are always read from an immutable reference (`origin/main` → `HEAD` → wave-start SHA-256 snapshot).
6. **Five-State Evidence Verdicts & Able-to-Fail Rule:**
   * Every verification gate emits one of `pass | fail | blocked | skipped | error`. A `blocked`, `skipped`, or `error` verdict is **never** coerced to `pass`.
   * A newly written holdout or live verifier is a draft until observed failing against a broken variant ("a check you've never seen fail proves nothing").
7. **Baseline First, Telemetry Second:**
   * Ship **Milestone 1** first, run 5–10 real waves in T3 Code, and inspect `attempts.jsonl` / `events.jsonl` / `outcomes.jsonl` via `loopsync stats` before tuning **Milestone 2**.

## 2. Three-Tier Multi-Harness Architecture & Caching Contract

| Role | Default Model & Auth Lane | Default Harness | Responsibilities | Caching & Sandbox Contract |
| :--- | :--- | :--- | :--- | :--- |
| **Orchestrator** (`loopsync-spec`, `loopsync-plan`, `loopsync-run`, `loopsync-arch-audit`) | `claude-opus-5-5` (Claude Pro/Max via `claude auth login`) | `claude` (`src/harnesses/claude.ts`) — interactive in T3 Code | Stage 0 `grill` → `spec` → DAG `plan`; brownfield architecture audits; wave dispatch; circuit-breaker escalation; final sign-off | Claude subscription sessions get a 1h prompt-cache TTL by default (`CLAUDE_CODE_PROMPT_CACHE_TTL` accepts only `5m` or `1h`); no keepalive pings. Log cache-read tokens to `attempts.jsonl`. Return compact JSON summaries (`<= 20` lines) + log paths, never raw stdout. |
| **Builder** (`loopsync-loop`) | `deepseek-v4.1-flash` (`1017`) via OpenCode Go (`https://opencode.ai/zen/go/v1`) | `pi` (`src/harnesses/pi.ts`, fallback `opencode`) | Scoped vertical-slice implementation, Tier 1 TDD loop at pre-agreed seams, double-run bug repro, mechanical `deslop`, log triage | Isolate in `PI_CODING_AGENT_DIR=~/.loopsync/pi-agent`. Load **only** `pi-opencode-go-cache` via `--no-extensions -e <path>` (adds up to 4 `cache_control` markers, and `prompt_cache_retention: "24h"` only when the model declares long retention; it does not set `prompt_cache_key`). Static `AGENTS.md` (`<= 120` lines) + `INVARIANTS.md` first; dynamic task state last. Wrap in `srt` (M2). |
| **Reviewer / Judge** (`loopsync-review`, `src/verify/judge.ts`) | `gpt-6.2-sol` (ChatGPT Plus/Pro OAuth via `codex login`) | `codex` (`src/harnesses/codex.ts`, fallback `pi`) | Tier 3 fresh-context review (1 pass on Tier 0/1; 2 parallel Dual-Axis + execution-proven `interrogate` passes on Tier 2), holdout grading, 3-round convergence gate | Invoke `codex exec --ephemeral --json --sandbox read-only --model gpt-6.2-sol -c model_reasoning_effort="high"`. Assemble prompt strictly as `[Static REVIEW.md] -> [Static INVARIANTS.md] -> [Matched checklist] -> [Task spec + git diff LAST]` to maximize prefix reuse (retention window unverified). The existing HTTP OpenAI-compatible judge stays available only as an explicit opt-in (`verification.tier3.baseUrl` + `apiKey` set in `loopsync.json`). |

## 3. Harness Isolation & Verified Platform Edge Cases

Every harness adapter must enforce these exact runtime guardrails:

| Harness | Required Isolation Flags & Environment | Verified Edge Cases to Handle |
| :--- | :--- | :--- |
| **`claude`** (`src/harnesses/claude.ts`, `src/telemetry/claude-config.ts`) | Write a per-worker settings JSON (`claude-worker-settings.json`) in the run's mcp directory (`.loopsync/runs/<run-id>/mcp/<task-id>/`) with `"disableAllHooks": true` and `"autoMemoryEnabled": false`. Pass `--settings <tmp.json> --setting-sources "" --mcp-config <tmp-mcp.json> --strict-mcp-config`. Set `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. Inject `OTEL_*` only on the child process. Strip `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. When loopsync telemetry hooks are in the worker settings file, `disableAllHooks` is `false` so those hooks run; user hooks are still excluded by `--setting-sources ""`. | `--bare` breaks OAuth. Without `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `disableAllHooks: true`, `--setting-sources ""` still loads `claude.ai` MCP connectors and auto-memory. On abort, send `SIGINT` first so Claude exits cleanly before `SIGTERM`/`SIGKILL`. |
| **`pi`** (`src/harnesses/pi.ts`) | Set `PI_CODING_AGENT_DIR=~/.loopsync/pi-agent` and `PI_CODING_AGENT_SESSION_DIR=.loopsync/sessions/pi`. Pass `--no-extensions -e <resolved-path-to-pi-opencode-go-cache> --no-skills --skill <path-to-loopsync-loop>` (pi ≥ 1.7 also has `--agent-dir` / `--session-dir`). | Always attach `< /dev/null` (or `stdio: ['ignore', 'pipe', 'pipe']`) on `pi -p` to prevent open-pipe hangs. `pi` has no built-in OS sandbox; wrap in `srt` in Milestone 2. |
| **`codex`** (`src/harnesses/codex.ts`) | Pass `--ephemeral --json --sandbox read-only -c model_reasoning_effort="high"`. Strip `OPENAI_API_KEY` and `CODEX_API_KEY`. Never mutate `~/.codex/config.toml`. | `CODEX_HOME` must remain writable even in `--ephemeral --sandbox read-only` (Codex writes `installation_id` on startup). `gpt-6.2-sol` accepts `low|medium|high|xhigh|max|ultra` and rejects `none`. Do **not** wrap in `srt` (nested bubblewrap fails where user namespaces are unavailable). |
| **`opencode`** (`src/harnesses/opencode.ts`) | Pass `opencode run --format json --auto "<prompt>"`. Write explicit `deny` rules in a per-worker config for `git push *`, `rm *`, and sensitive paths, using the V2 `permissions` array (`{action, resource, effect}`, action `shell` for commands). | OpenCode ≥ 2 defaults unmatched permissions to `ask`, but `--auto` approves everything not explicitly denied, so deny rules are mandatory. Wrap in `srt` in Milestone 2. |
| **`srt`** (`@anthropic-ai/sandbox-runtime`, M2) | Allow writes only to `<worktreePath>` and a per-worker temp dir. Deny reads on `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, and `.env*`. Default outbound network to deny; allow OpenCode Go via `allowUnixSockets`. | **Linux `bubblewrap` glob bug:** `denyRead` patterns starting with a wildcard (`**/.env*`) are silently skipped on Linux. Always resolve concrete/anchored paths (e.g., `./**/.env*` or absolute paths) and assert `SandboxManager.getLinuxGlobPatternWarnings()` is empty. On native Windows, srt has `srt-win`/`mxc` backends; evaluate them in M2, else degrade to worktree + tool-pruning isolation (or WSL2). |

## 4. Hot-Swappable 4-Layer Configuration System

> Repo note: `~/.loopsync/` in this spec means the loopsync home `updateHome(env)` (`$LOOPSYNC_HOME`, default `~/.local/share/loopsync`); the resolver is `src/config/roles.ts`.

Resolve every role (`orchestrator`, `builder`, `reviewer`, `explore`, `deslop`) in strict precedence order (highest wins):

1. **CLI One-Off Override:** `loopsync wave --role builder=pi:glm-5.3 --role reviewer=claude:claude-opus-5-5`
2. **Repo `loopsync.json`:** Repo-specific verification commands, protected paths, risk rules, and optional role overrides.
3. **Named Global Profile (`~/.loopsync/profiles.json`):** Switchable via `loopsync profile use <name>` (e.g., `default-oauth`, `fast-go`, `all-claude`, `quota-saver`).
4. **Global Machine Defaults (`~/.loopsync/config.json`) + Model Catalog (`~/.loopsync/models.json`):** Single source of truth so upgrading a model (`loopsync config set roles.builder.model deepseek-v5-flash`) updates every repo without recompiling TypeScript.

### Core TypeScript Contracts (`src/harnesses/types.ts`)

```ts
export type AuthLane = "oauth_cli" | "uds_proxy_key";
export type SandboxMode = "none" | "native_readonly" | "srt" | "srt_readonly";
export type ToolProfile = "orchestrator_minimal" | "builder_scoped" | "reviewer_readonly";

export interface HarnessCapabilities {
  supportsReasoningEffort: boolean;
  allowedReasoningEfforts: string[]; // e.g., gpt-6.2-sol: ["low","medium","high","xhigh","max","ultra"]
  supportsNativeReadOnlySandbox: boolean;
  supportsJsonSchema: boolean;
  authLane: AuthLane;
}

export interface RoleConfig {
  harness: "claude" | "pi" | "codex" | "opencode";
  model: string;
  provider?: string;
  reasoningEffort?: string; // validated against capabilities.allowedReasoningEfforts
  auth: AuthLane;
  envStrip: string[];
  sandbox: SandboxMode;
  allowExtensions?: string[];
  toolProfile: ToolProfile;
  targetDurationSec?: number;
  maxTurns?: number;
  maxRounds?: number;
  requireCrossVendorFromBuilder?: boolean;
  fallback?: Array<{
    harness: "claude" | "pi" | "codex" | "opencode";
    model: string;
    provider?: string;
    sandbox?: SandboxMode;
  }>;
}
```

When a user hot-swaps a role, the coordinator inspects `adapter.capabilities`, drops unsupported flags (e.g., `reasoningEffort`), and engages `srt_readonly` if `supportsNativeReadOnlySandbox === false`.

### Quota & 429 Cooldown Handling

Track rolling 5-hour subscription quota / `429` responses in `src/state/store.ts` via `throttled_until` per `(harness, model)`. On `429`, set a cooldown timestamp and fail over to `role.fallback[0]` at the next task boundary (never thrashing models mid-turn).

## 5. Brownfield & Existing Codebase Support

LoopSync must drop cleanly into messy, legacy, or large existing repositories without polluting them or forcing a rewrite.

### Progressive Context & Repo Footprint

* **`AGENTS.md` (`<= 120` lines hard cap):** Table of contents only (core commands, domain layout, pointers to `INVARIANTS.md`, `GLOSSARY.md`, `docs/adr/`, and skills). Never overwrite an existing `CLAUDE.md`; if absent, create a 3-line shim pointing to `AGENTS.md`.
* **`GLOSSARY.md` & `docs/adr/` (created lazily):** Canonical domain vocabulary and Architecture Decision Records so agents use domain nouns rather than leaky handler/class names.
* **`loopsync init` & `loopsync probe`:**
  * Auto-detect languages, package managers, monorepo tools, linters (`oxlint`, `biome`, `eslint`, `ruff`, `clippy`), typecheckers (`tsc`, `ty`, `pyright`), and test runners (`vitest`, `jest`, `pytest`, `cargo nextest`, `go test`).
  * Compute **Agent Compatibility Score (0–100):** `round((deterministic_score * 0.7) + (workflow_score * 0.3))` (evaluating fast lint/test scripts, strict typechecking, `.gitignore` / `.worktreeinclude` hygiene, and 3 read-only workflow checks: startup, validation speed, docs reliability).
  * Preview a dry-run diff + prioritized Top Fixes before writing any files.

### Bundled Skills (`bundled-skills/`)

Preserve existing skills (`loopsync-spec`, `loopsync-plan`, `loopsync-run`, `loopsync-loop`, `loopsync-review`) and add/upgrade:

1. **`loopsync-spec` (Upgraded with `grill` + `domain-modeling` + `able-to-fail`):**
   * Inspects the repo first (*facts are the agent's job, decisions are the user's*).
   * Grills the user in numbered plain-English rounds with a recommended default per branch.
   * Lazily creates/updates `GLOSSARY.md` and `docs/adr/` as decisions settle.
   * Outputs behavioral spec, non-negotiable invariants, pre-agreed public test seams (with plain-English trade-offs), and out-of-worktree holdout scenarios.
2. **`loopsync-loop` (Upgraded with Double-Run Bug-Fix Protocol):**
   * For bug-fix tasks, enforces: observe broken state → reset state for independence → reproduce a **second time** (cross-checking persisted state, not just UI text) → commit the failing repro test *before* the fix commit → repeat the patched path **twice** on the real surface.
3. **`loopsync-arch-audit` (New — Modeled on Matt Pocock's `improve-codebase-architecture` + `codebase-design`):**
   * `disable-model-invocation: true` (user-invoked only; never runs automatically mid-wave).
   * **Read-only survey:** Never edits source code directly.
   * **Hot-spot & Deletion-Test Filters:** Scans `git log --oneline` hot spots first (skipping untouched cold code) and filters candidates through the **deletion test** (would deepening/merging this shallow module concentrate complexity behind a smaller interface, or just move it?).
   * **Output:** Writes a self-contained offline HTML report to OS temp dir (`$TMPDIR/architecture-review-<ts>.html`) with candidate cards (files, friction, plain-English deepening proposal, before/after SVG diagram, `Strong | Worth exploring | Speculative` badge, and ADR conflict callouts).
   * **Grilling Loop:** Asks which candidate to explore, updates `GLOSSARY.md`, offers an ADR if the user rejects a candidate for a load-bearing reason, and hands the chosen candidate into `loopsync-spec` → `loopsync-plan` → `loopsync-run`.
4. **`loopsync-diagnose` (New — Modeled on `diagnosing-bugs`):**
   * Structured reproduction and root-cause loop for hard brownfield bugs/regressions; routes back to `loopsync-arch-audit` when no clean test seam exists to lock the bug down.
5. **`loopsync-verify-init` & `loopsync-verify-maintain` (New — Modeled on `pstack`'s Self-Proved Verify Skills):**
   * **`loopsync-verify-init`:** Interviews the repo (*Surface, Run, Drive, Observe, Isolate*) and generates a committed `verify-<app>` skill with **six mandatory sections** (**Launch** from an empty data dir, **Doctor** read-only health/ownership check, **Drive** stable ARIA/route/CLI handles, **Evidence** real user path + side effects without trusting `--dry-run`, **Cleanup** killing only started PIDs while evidence survives teardown, and **Helpers**) plus a `features/` map (*Sub-features, User POV, Driving, Gotchas*) stamped with `sync_commit` SHA and covered file globs.
   * **Self-Proof Gate:** Before handoff, executes `launch → doctor → drive 1 feature → capture evidence → cleanup → confirm evidence survives`.
   * **`loopsync-verify-maintain`:** Runs parallel read-only source readers per feature + one coordinator live pass, ending strictly in `clean | changed | blocked`. Edits **only** the verify-skill directory—never product code—so broken features surface as regressions.
6. **Optional On-Demand Verification Skills (`disable-model-invocation: true`):**
   * **`loopsync-visual-parity`:** Freezes a baseline screenshot before UI refactors and requires zero pixel delta rather than subjective LLM visual approval.
   * **`loopsync-benchmark-checklist`:** Vets any claimed performance speedup against 7 checks (bottleneck named, prod tuning on both sides, physical bounds, correctness, alternating-run median+range, end-to-end impact, work inside timed region) or marks it `INCONCLUSIVE`.

## 6. Multi-Tier Verification, Risk Tiers & Anti-Tamper Controls

### Four-Tier Verification Pyramid

| Tier | Checks & Latency Target | Enforcement |
| :--- | :--- | :--- |
| **Tier 0** (`< 2s`, 0 tokens) | Fast linter + anti-slop (`oxlint` / `biome` / `ruff` / `clippy`), incremental typecheck, `gitleaks` secret scan, **Test-Tamper Detector**, immutable policy check, 1,000-line file sprawl check | Host coordinator runs before tests or LLM review. Redirects raw stdout to `.loopsync/logs/`, returning compact failure summaries. |
| **Tier 1** (`5s–60s`, 0 tokens) | Impacted selective tests (`vitest --changed`, `jest --changedSince`, `pytest-testmon`, `turbo --affected`, `cargo nextest`, `go test -race`) with **base-fault exclusion** (`src/verify/baseline.ts` excludes pre-existing base-branch failures unless newly reached) | Runs in sandboxed worktree; serialized via `test_lock` when free host RAM `< 3.0 GB`. |
| **Tier 2** (`1–3 min`) | Self-proved `verify-<app>` live smoke harness + **out-of-worktree Holdout Scenarios** mounted read-only outside worker write scope (validated by the **able-to-fail** gate on creation) | Acquires `ui_lock` mutex to serialize Playwright / browser runs. Checks `sync_commit` staleness on `features/` maps. |
| **Tier 3** (`1–4 min`) | **Risk-Tiered Fresh-Context Review** via `codex exec` (`gpt-6.2-sol`, `high` effort) using immutable base-ref `REVIEW.md` + diff-matched `.loopsync/reliability-checklist.yml` | **Tier 0/1:** 1 structured pass. **Tier 2:** 2 parallel fresh-context Dual-Axis passes (1: Security/Spec/Reliability; 2: Standards/Code-Judo) with **execution-proven `interrogate` mode** (blocking findings must cite a deterministic gate or supply an executable repro command that the coordinator independently reruns and logs; unexecuted findings are dropped and shared root causes merged). Hard **3-round convergence cap**; diff-only re-review after round 1. |

### Deterministic Test-Tamper Detector (Tier 0)

Scan every test-file diff and block (`fail`) commits introducing:
* `tamper/test-skipped`: newly added `.skip`, `xit`, `xtest`, `@pytest.mark.skip`.
* `tamper/assertion-weakened`: deleted assertions or weakened matchers (e.g., `toEqual` → `toBeTruthy`).
* `tamper/mock-added`: newly mocked modules under test.
* `tamper/baseline-touched`: regenerated snapshots/baselines without explicit `--allow-test-update`.

### 3-Step Immutable Policy Resolution

Load `REVIEW.md`, `INVARIANTS.md`, `loopsync.json` risk rules, and `.loopsync/reliability-checklist.yml` in order:
1. `origin/<defaultBranch>` (if remote exists), else
2. local `HEAD` before wave start, else
3. wave-start SHA-256 snapshot pinned into `policy_ref_sha` on every receipt.
Unattended worker commits must never modify protected policy/rubric files.

### Risk Tiers & Non-Coder Governance

| Risk Tier | Scope | Verification & Review Depth | Human Gate |
| :--- | :--- | :--- | :--- |
| **Tier 0 (Reversible)** | Docs, tests, internal refactors with 0 public API delta | Tiers 0–1 + 1-pass Tier 3 | 0 approvals (optional auto-land if enabled). |
| **Tier 1 (Standard)** | New features, UI/API changes, dependency updates | Tiers 0–2 (with Holdouts) + 1-pass Tier 3 + proof-backed `blast-radius` safety check | Offline HTML Evidence Report sign-off before `land`. |
| **Tier 2 (Protected / Irreversible)** | `**/auth/**`, `**/billing/**`, `**/migrations/**`, `**/security/**`, `.github/**`, `AGENTS.md`, `REVIEW.md`, `INVARIANTS.md`, `loopsync.json` | Tiers 0–2 + **2-pass Dual-Axis + execution-proven `interrogate` Tier 3** + proof-backed `blast-radius` + cross-vendor requirement | **Hard stop** before mutation/land; present 2–3 plain-English options with a recommendation. Non-overrideable by AI. |

### Hash-Chained Evidence Receipts, `git patch-id` Continuity & Merge Read-Back (`src/actions/receipt.ts`, `src/actions/land.ts`)

* **Receipt Schema:** Append-only `.jsonl` ledger where each entry includes: `seq`, `prev_hash` (`"GENESIS"` for seq 0), `entry_hash` (SHA-256 of canonical payload), `ts`, `run_id`, `task_id`, `state` (`PENDING | BUILT | VERIFIED | REVIEWED | LANDED`), `tier`, `command`, `exit_code`, `duration_ms`, `verdict` (`pass | fail | blocked | skipped | error`), `git_base_sha`, `git_head_sha`, `git_patch_id`, `git_dirty`, `policy_ref_sha`, `stdout_sha256`, `stderr_sha256`, `log_path`, and `findings_summary` (max 10 items).
* **`git patch-id` Continuity:** When landing after a rebase onto fresh `main`, compare `git patch-id` between the verified SHA and the rebased HEAD. If identical, deterministic Tier 0/1/3 verdicts carry forward without re-running (always re-run live-surface Tier 2 checks that lack a deterministic build artifact).
* **Contiguous Prefix Landing & Post-Merge Read-Back:** Land only the contiguous verified prefix bottom-up. After merging a PR, verify actual merge state via `gh pr view --json state,mergedAt,baseRefName` (since `--auto` / merge queues return exit `0` without merging).

## 7. Local Systems Engineering & T3 Code Integration

1. **T3 Code Linked-Worktree Support (`src/git/worktree.ts`):**
   * Detect linked worktrees by comparing `git rev-parse --git-dir` vs. `--git-common-dir`.
   * **Single-task wave inside a T3 Code worktree:** run `in-place` on the active T3 Code branch (no nested worktrees).
   * **Parallel wave:** provision `sibling` worktrees under `.loopsync/worktrees/<task-id>` anchored off `--git-common-dir` and merge back via `src/actions/land.ts`.
2. **Copy-on-Write (CoW) Dependency Hydration (M2, `src/git/worktree-setup.ts`):**
   * Never CoW-clone Git-tracked files (avoids Linux `FICLONE` `mtime` re-hashing).
   * CoW-clone only heavy gitignored caches listed in `.worktreeinclude` (`node_modules/`, `target/`, `.venv/`): `cp -c -R` on macOS APFS, `cp --reflink=auto -R` on Linux btrfs/XFS, falling back to offline-cache installs (`pnpm install --offline` / `npm ci --prefer-offline`). Never symlink `node_modules` or `.env`.
   * Assign a verified-free TCP port to `.worktree-port` (`PORT`, `APP_PORT`) per worktree.
3. **Detached Process-Group Reaper (`src/harnesses/launch.ts`):**
   * Spawn all workers and commands with `detached: true` on POSIX.
   * On timeout, abort, or parent `SIGINT`/`SIGTERM`: destroy stdio pipes and signal the entire process group via `process.kill(-pid, 'SIGINT')` → 3s → `SIGTERM` → 5s → `SIGKILL` (or `taskkill /PID <pid> /T /F` on Windows). Zero orphan child processes.
4. **Role-Weighted RAM Scheduler (`src/actions/wave.ts`):**
   * Reserve `1.5 GB` free host RAM. Weight active slots: `pi: 0.4 GB`, `codex: 0.6 GB`, `claude: 1.2 GB`, `testRunner: 1.4 GB`.
   * Serialize test runners via `test_lock` whenever free RAM `< 3.0 GB`.

## 8. Module-by-Module Mapping to `masterwushi/loopsync`

| Subsystem | Existing Files to Extend | Key Changes |
| :--- | :--- | :--- |
| **CLI & Config** | `src/bin/loopsync.ts`, `src/bin/cli-args.ts`, `src/state/store.ts` | Add 4-layer config resolver (`~/.loopsync/{config,profiles,models}.json` + `loopsync.json` + `--role`), `doctor`, `profile`, `config`, and `gc` alias for `clean`. |
| **Harnesses** | `src/harnesses/{types,claude,codex,pi,opencode,launch,tool-pruner}.ts` | Add `capabilities`, OAuth-only isolation flags, role-based tool profiles, detached `-pid` process-group reaper, and `srt` wrapper (M2). |
| **Worktrees & Land** | `src/git/{worktree,worktree-setup,base-branch}.ts`, `src/actions/{wave,land}.ts` | T3 Code linked-worktree detection (`in-place` vs `sibling`), role-weighted RAM scheduler, CoW `.worktreeinclude` hydration (M2), `.worktree-port`, `git patch-id` continuity, contiguous prefix landing, and `gh pr view` merge read-back. |
| **Verification & Judge** | `src/verify/{tier1,tier2,baseline,judge}.ts`, `src/actions/reviews.ts`, `src/guards/circuit-breaker.ts` | Tier 0 anti-slop + `gitleaks` + Test-Tamper Detector; base-fault exclusion; 3-step immutable policy loader; `codex exec` (`gpt-6.2-sol`) default judge; risk-tiered 1-pass vs Dual-Axis + execution-proven `interrogate` review; 3-round convergence cap; able-to-fail holdouts + `ui_lock` (M2). |
| **Receipts, Reports & Init** | `src/actions/{receipt,report,init,probe,clean,judge-label,judge-report}.ts`, `src/adapters/detector.ts` | Hash-chained 5-state receipts with `git_patch_id`; Agent Compatibility Score (`0.7*det + 0.3*wf`); offline Interactive HTML Evidence Report (`/bro` summary, proof-backed `blast-radius` safety check, SVG diagram, steering JSON); incident-to-checklist feedback via `judge-label` → `.loopsync/reliability-checklist.yml`. |
| **Skills & Telemetry** | `bundled-skills/*`, `src/telemetry/claude-config.ts` | Upgrade `loopsync-spec` (`grill` + `GLOSSARY.md`) and `loopsync-loop` (double-run bug-fix repro); add `loopsync-arch-audit`, `loopsync-diagnose`, `loopsync-verify-init`, `loopsync-verify-maintain`, `loopsync-visual-parity`, and `loopsync-benchmark-checklist`; restrict `claude-config.ts` to per-worker temp files; track `throttled_until` cooldowns. |

## 9. Phased Build Plan (Milestone 1 → Checkpoint → Milestone 2)

Implement strictly one vertical slice at a time. Write failing behavioral tests at the agreed seam first, implement the minimal clean change, and verify with `npm test && npm run typecheck`.

### Milestone 1: Core OAuth Multi-Harness Factory & T3 Code Integration

* **Slice 1 — 4-Layer Config, Zero-Bleed Isolation & `loopsync doctor`:**
  * Implement 4-layer config resolver + `loopsync profile` / `loopsync config` / `loopsync doctor`.
  * Add `HarnessCapabilities` to `src/harnesses/types.ts` and update `claude.ts`, `pi.ts`, `codex.ts`, `opencode.ts` with Section 3 isolation flags.
  * Refactor `src/telemetry/claude-config.ts` to emit per-worker temp `--settings` files only.
  * Trim `loopsync`'s own `AGENTS.md` to `<= 120` lines.
  * Update `AGENTS.md` so Codex, Pi, and OpenCode are no longer "frozen"; add `"engines": { "node": ">=22" }` to `package.json`.
  * **Done Predicate:** `loopsync doctor` verifies Claude `apiKeySource === "none"` (with API keys stripped; a missing field is `blocked`, never `pass`), Codex OAuth session, and `pi-opencode-go-cache` inside `~/.loopsync/pi-agent`; `~/.claude/settings.json` mtime is untouched; `npm test` green.
* **Slice 2 — T3 Code Linked-Worktree Support, Process-Group Reaper & RAM Scheduler:**
  * Add `--git-dir` vs `--git-common-dir` detection in `src/git/worktree.ts` (`in-place` for single tasks inside T3 Code; `sibling` for parallel waves).
  * Add `detached: true` + `-pid` process-group cleanup (`SIGINT` → `SIGTERM` → `SIGKILL`) in `src/harnesses/launch.ts`.
  * Add role-weighted RAM concurrency controller and `test_lock` serialization in `src/actions/wave.ts`.
  * **Done Predicate:** Single-task wave in a linked worktree commits directly to that branch; parallel wave uses sibling worktrees and lands cleanly; killing a hung worker with grandchild subprocesses leaves zero orphan PIDs.
* **Slice 3 — Three-Model Routing, Static Cache Prefixes, Tool Pruning & Bug-Fix Repro:**
  * Route `orchestrator` (Opus 5.5), `builder` (Pi `deepseek-v4.1-flash`), and `reviewer` (Codex `gpt-6.2-sol`) in `wave.ts`, `judge.ts`, and `reviews.ts`, with `throttled_until` 429 fallback.
  * Enforce static-first prompt ordering in `pi.ts` and `judge.ts`, and role-based tool profiles in `tool-pruner.ts`. (No Opus keepalive: subscription sessions already use a 1h cache TTL.)
  * Add double-run independent-reset bug-fix protocol (failing repro commit before fix commit) to `bundled-skills/loopsync-loop/SKILL.md`.
  * **Done Predicate:** End-to-end wave routes all 3 roles over OAuth/subscription lanes, logs cache hit rates and role metadata to `attempts.jsonl`, and falls back cleanly on simulated 429.
* **Slice 4 — Tier 0–1 Gates, Immutable Policy, `git patch-id` Continuity & Merge Read-Back:**
  * Implement 3-step immutable policy loader in `src/git/base-branch.ts` and base-fault exclusion in `src/verify/baseline.ts`.
  * Add Tier 0 fast linter, `gitleaks`, and Test-Tamper Detector (`tamper/test-skipped`, `assertion-weakened`, `mock-added`, `baseline-touched`) in `src/verify/tier1.ts`.
  * Implement hash-chained 5-state receipts with `git_patch_id` in `src/actions/receipt.ts`; update `src/actions/land.ts` for `git patch-id` rebase continuity, contiguous prefix landing, and `gh pr view` post-merge read-back.
  * **Done Predicate:** Sabotage fixture diffs (`.skip`, weakened assertion, fake secret, modified `REVIEW.md`) fail Tier 0 deterministically; mutating any ledger line fails chain verification; clean rebase preserving `git patch-id` lands without forcing Tier 0/1 re-runs; unmerged `--auto` PR fails read-back check.

> **Milestone 1 Checkpoint:** Run 5–10 real waves in T3 Code. Inspect `loopsync stats` for DeepSeek cache hit rate, Opus cache-read ratio, and Sol 6.2 false positives before starting Milestone 2.

### Milestone 2: Containment, Self-Proved Verification & Non-Coder Governance

* **Slice 5 — `srt` OS Sandbox, UDS OpenCode Go Proxy & CoW Hydration:**
  * Wrap `pi`, `opencode`, and raw shell test runners in `@anthropic-ai/sandbox-runtime` (`srt`) on macOS/Linux (never wrap `codex`; graceful fallback on Windows). Enforce concrete/anchored `denyRead` paths and assert `getLinuxGlobPatternWarnings()` is empty.
  * Implement host-side OpenCode Go credential proxy over a scoped Unix domain socket (`/tmp/loopsync-go-<runId>.sock` via `allowUnixSockets`).
  * Add CoW `.worktreeinclude` hydration (`cp -c -R` / `cp --reflink=auto -R` + offline fallback) and `.worktree-port` in `src/git/worktree-setup.ts`.
  * **Done Predicate:** Sandboxed `pi` worker reaches OpenCode Go via UDS proxy, cannot read `~/.ssh` or `.env`, cannot reach arbitrary domains, and hydrates ignored caches via CoW where supported.
* **Slice 6 — Tier 2 Able-to-Fail Holdouts, Execution-Proven `interrogate` Review & 3-Round Gate:**
  * Mount out-of-worktree holdout scenarios read-only in `src/verify/tier2.ts` with **able-to-fail** creation check, `sync_commit` staleness detection, and `ui_lock` serialization.
  * Implement Tier 0/1/2 risk classifier gating 1-pass vs. 2-pass Dual-Axis + **execution-proven `interrogate`** Tier 3 review (coordinator independently reruns blocking repro commands and drops unexecuted findings) and Tier 2 human hard-stop.
  * Enforce 3-round convergence cap in `src/guards/circuit-breaker.ts` and `src/actions/reviews.ts`.
  * Bundle optional `loopsync-visual-parity` and `loopsync-benchmark-checklist` skills.
  * **Done Predicate:** Builder cannot read/write holdouts during build; unexecuted blocking findings on Tier 2 are dropped; verified repro commands appear in receipts; non-converging loops halt cleanly at round 3.
* **Slice 7 — Self-Proved Verify Skills, Brownfield Audit, Proof-Backed `blast-radius` HTML Report & `clean`/`gc`:**
  * Upgrade `bundled-skills/loopsync-spec` (`grill` + `GLOSSARY.md` + `docs/adr/`); add `loopsync-arch-audit`, `loopsync-diagnose`, `loopsync-verify-init` (6 sections + `features/` map + self-proof gate), and `loopsync-verify-maintain` (`clean | changed | blocked`).
  * Add Agent Compatibility Score (`0.7*det + 0.3*wf`) and dry-run preview to `src/actions/init.ts` and `src/actions/probe.ts`.
  * Implement offline Interactive HTML Evidence Report in `src/actions/report.ts` (plain-English `/bro` summary, coordinator-executed **`blast-radius` safety proof** for Tier 1/2, SVG diagram, proof gallery, hash-chained receipts, Copy-as-Steering-JSON bar).
  * Add `gc` alias to `src/actions/clean.ts` and wire `judge-label` incident feedback into `.loopsync/reliability-checklist.yml`.
  * **Done Predicate:** `loopsync report --html` renders completely offline with zero external CDN requests and displays executed `blast-radius` proof; `loopsync-verify-init` self-proof gate passes on a fixture app; `loopsync init --dry-run` scores TS/Python/Rust fixture repos accurately.

## 10. Explicit Non-Goals (Post-M2)

Do **not** implement these during Milestones 1 or 2:

* API-key billing paths, Messages API `advisor_20260301` tool, or `--max-budget-usd` dollar caps.
* Full formal verification tooling (TLA+/SMT/Lean) or automated `/statechart` generation (lightweight `sync_commit` staleness metadata is already included in M2).
* Staging Chaos Loops, Local Digital Twins, or standalone `loopsync eval` / DeepEval suites (use `judge-label` + `.loopsync/reliability-checklist.yml` instead).
* Sleep-time "dreaming" memory consolidation or `node:sqlite` migration (revisit only if M1/M2 telemetry proves contention).

## 11. Verification Commands

Run after every slice:

```bash
npm test
npm run typecheck
npx loopsync doctor
```