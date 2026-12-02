# Agent Guide: runtime state and detailed conventions

Detail moved out of `AGENTS.md` to keep it within the 120-line cap
(`docs/MASTER_SPEC.md` §5). `AGENTS.md` stays the table of contents.

## Test runner notes

- `vitest.config.ts` sets `maxWorkers` to half of `os.availableParallelism()` (min 1); set
  `LOOPSYNC_TEST_MAX_WORKERS=<positive integer>` to override it.
- `test/setup/orphan-watchdog.ts` (vitest `setupFiles`) SIGKILLs a forks test worker when its
  parent dies: upstream vitest #11241 makes orphaned workers loop on "Channel closed" until OOM.

## Runtime state in consumer repos

- `.loopsync/runs/<run-id>/` — `SPEC.md`, `tasks.json`, `EXECUTION.md`, `receipts/<sha>.json`, `logs/`,
  `artifacts/tier2/`.
- `tasks.json` tasks have an optional `description` (longer worker instructions; `title` stays
  short). Workers get it under the title in their prompt (`src/engine/prompt.ts`). `task` add/set
  accept `description` and `subject`.
- Plan-time protected-path rule: `task` (every op, including `list`) and `wave` (before any worker
  starts) reject a task whose `ownedPaths` entry matches a `guards.protectedPaths` glob or is a
  glob (for example `**`) that covers a protected pattern's static prefix. The error names the task
  id, path, pattern, and fix. The path is never dropped silently.
- `land` rejects a run with a `failed`, `blocked`, `pending`, or `in_progress` task (`LandGateError`
  lists them) unless `allowIncompleteTasks: true` (CLI `--allow-incomplete-tasks`); the `land` event
  then records the override and the incomplete task ids. A missing `tasks.json` is fine.
- SHA base: `start` with a commit SHA as base stores a local branch that contains it in
  `state.json` `baseBranch` (current branch, else `project.defaultBranch`) and the SHA in `baseRef`;
  it fails when no branch contains it. `land` and `clean` resolve an old SHA `baseBranch` the same
  way (`src/git/base-branch.ts`).
- Tier 1 retries: a failed, not timed-out check reruns up to `verification.tier1Retries` times
  (integer 0-3, default 1; per-check `retries` overrides it) and passes if a rerun passes. The
  result and the `verify.check` event have `attempts` (`exitCode`, `passed`, `durationMs`,
  `failureHash`, `fullLogPath` per run) and `flaky: true` when a failed run was followed by a pass. Checks run with
  `NO_COLOR=1` and `FORCE_COLOR=0` unless `check.env` overrides them; ANSI escapes are stripped
  from captured output before redaction, logs, truncation, excerpts, and failure hashes.
- Saved worker refs (`src/engine/repair.ts`): before `wave` deletes a worker branch it keeps the
  commits at `refs/loopsync/<runId>/<taskId>/a<n>[-N]` (an existing ref is never overwritten; the
  first free `-2`, `-3`, ... suffix is used). When good worker commits are lost to a candidate
  reset, or when a failed attempt left uncommitted work that no other guard rejected, loopsync
  commits that work as a WIP commit and the task gets `savedRef` in `tasks.json`. Its next
  attempt cherry-picks the saved commits before the worker starts (the prompt says so; on
  conflict the worker starts clean and the prompt names the ref). Commits rejected for protected
  paths are kept but never reused. `clean` and `land` delete `refs/loopsync/<runId>/*`.
- Worker report and typed verify failures: workers edit files, emit the WorkerReport, and exit;
  they do not run tests, typechecks, builds, or `loopsync verify` themselves (loopsync's Tier 1
  gate verifies after each worker exits and returns failures on the next attempt). Worker rules
  ask each worker to end its final message with one fenced `json` WorkerReport —
  `{"status": "done" | "partial" | "blocked", "summary": "<max 500 chars>", "changedFiles":
  ["<path>"], "notes": "<optional, max 1000 chars>"}`.
  `parseWorkerReport` (`src/engine/envelopes.ts`) takes the last fenced `json` block, else the last
  balanced top-level JSON object, from the worker stdout and never throws. Tolerant mode: a missing
  or invalid report does not change an attempt's outcome, retry count, or failure hash.
  `wave` writes `logs/wave-<n>-verify.json` beside the human-readable `logs/wave-<n>-verify.log`:
  a redacted array of failure envelopes (`source` `tier1|guard|drift`, `checkId`, `command`,
  `exitCode`, `failureHash`, `failures` — up to 20 lines of at most 300 chars — `fullLogPath`).
  The next retry prompt's "Last candidate verification failure" section renders from those
  envelopes (capped at 1600 chars); passed checks and the full receipt JSON never appear.
- `.loopsync/worktrees/<run-id>/` — isolated git worktrees.
- Engine review (`src/engine/steps/review.ts`): after a passing wave gate and unless
  `review.mode` is `off`, the `reviewer` role runs in `plan` mode in a separate detached
  worktree at the gated commit, with no builder context, over `SPEC.md` acceptance criteria,
  the task list, and `git diff <base>..<gated sha>`. `shadow` (default) records the verdict and
  never blocks; `gated` advances only on `approve`, otherwise it rolls back the candidate and
  fails the wave's tasks with a `review:` reason. The verdict is stored in run state as
  `engineReview`, on the wave result as `review`, and as the `review.verdict` telemetry event.
- Run layouts (`state.json` `layout`; missing means `sibling`). `start` takes
  `layout: "auto" | "in-place" | "sibling"` (default `auto`).
  - `sibling` (default behavior): `start` creates the candidate worktree
    `.loopsync/worktrees/<run-id>/` on branch `loopsync/<run-id>`. `land` rebases when the base
    moved and fast-forwards the local base branch. `clean` removes the candidate worktree and the
    merged run branch.
  - `in-place`: for a user's linked worktree (`git worktree add`, for example T3 Code). `auto`
    picks it only when the repo root is a linked worktree, the tree is clean, and HEAD is a named
    branch that is not the base branch; explicit `in-place` fails and names the failed condition.
    The candidate is the linked worktree itself, on its current branch, with `baseSha` = HEAD; no
    worktree is created. `wave` runs a single runnable task directly in the checkout and uses
    sibling worker worktrees for more. `land` needs a passing receipt bound to HEAD and a passing
    review; it never rebases or moves the base branch, records the run as landed at HEAD, and
    keeps the worktree and branch. `clean` removes only the run directory, leftover worker
    worktrees `.loopsync/worktrees/<run-id>--<task>/` with their branches, and run refs.
- `.loopsync/telemetry/<run-id>/` — local telemetry (`src/telemetry/`). `events.jsonl` (loopsync
  actions: `action.call`, `wave.*`, `attempt.*`, `verify.check`, `guard.trip`, `redaction`, `retry`,
  `circuit.abort`, `review.verdict`, `receipt.written`, `pr.open`, `land`, `clean`, `ci.result`,
  `telemetry.degraded`, `transcript.missing`; `wave.start` has `taskCount` and `attempts`, task id
  to attempt number) and
  `outcomes.jsonl` (labels: `review`, `land`, `ci`, `reverted`). Every record has `schema: 1`,
  `ts`, `runId`, `kind`, and `taskId`, `attempt`, `wave`, `gitSha` when known. `attempt.end`
  always carries `envelope_valid` (boolean; false when the report is missing or invalid, including
  launch failures and empty output) and carries `envelopeClaimMismatch` (`claimedNotChanged`,
  `changedNotClaimed`) only when a valid report's `changedFiles` differ from the attempt's changed
  paths; both are telemetry only and never change the attempt outcome. `snapshot/` holds
  copies of `SPEC.md`, `tasks.json`, `state.json`, `receipts/`, and `logs/`, taken by `land` and
  before `clean` removes the run directory. `clean` never deletes this directory. Defaults:
  metadata on, content off, every string redacted, nothing leaves the machine. Details:
  `docs/BUILD_SPEC.md` "Telemetry".
- Telemetry analysis actions (`src/telemetry/analysis/`): `report` (`runId`) returns one run's
  totals, per-task attempts/cost/turns, retries, tools, denials, guard trips, failure hashes, API
  errors, and `missing` streams; `stats` (`since?`, `limit?`) aggregates all runs (pass@1, retry
  distribution, cost, top failure hashes, denials, landed, reverted) and appends one `reverted`
  outcome per landed SHA reverted on the default branch (only 7-40 hex SHAs; `newlyReverted`
  lists only outcomes it wrote). Readers skip bad lines into `skipped`. `report` `repo?` (absolute
  path of a registered repo) reports a run in that repo; an unregistered path is an error.
  `stats` `scope?: "repo" | "all"` (default `"repo"`, output unchanged); `"all"` reads every
  registry repo in place, keys runs by (root, runId), applies `since`/`limit` to the merged list,
  runs the revert check in each repo's root (writing into that repo's telemetry), and adds `repos`
  (`root`, `runs`, `passAt1`, `costUsd`, `landed`, `reverted`) and `missingRepos` (root or
  `.loopsync/telemetry/` gone).
- Claude worker telemetry (`wave` with harness `claude` only): `attempts.jsonl` (`attempt.metrics`
  parsed from stream-json), `otel.jsonl` (`otel.metric`, `otel.log`, `otel.span`), `hooks.jsonl`
  (`hook`), `raw/w<wave>-<taskId>-a<attempt>.stream.jsonl` (redacted stdout), and with
  `telemetry.content: true` `transcripts/<taskId>-a<attempt>-<sessionId>.jsonl`. One in-process
  receiver per wave on `127.0.0.1:0` takes OTLP `http/json` and HTTP hooks with a random
  per-wave token (`x-loopsync-token`); the token goes only in the worker env (OTEL_* vars and
  `LOOPSYNC_TELEMETRY_TOKEN`), never argv. Workers get
  `--settings .loopsync/runs/<run-id>/telemetry/<taskId>-a<attempt>.settings.json` (mode 0600,
  14 HTTP hook events). `telemetry.export.endpoint` forwards OTLP bodies to `<endpoint>/v1/<signal>`;
  failures count in `wave.end` `exportErrors`. A bind failure writes `telemetry.degraded` and the
  wave runs without OTLP/hooks; telemetry never fails a wave. Claude Code does not send the
  SessionStart hook in `-p` mode.
- OTel identity attributes (`user.email`, `user.account_uuid`, `user.id`, `organization.id`,
  `src/telemetry/identity.ts`) become `hmac-sha256:<16 hex>` keyed with the per-repo salt
  `.loopsync/telemetry/identity-salt` (32 random bytes, mode 0600, created once). The forwarded
  export body is always hashed; `otel.jsonl` keeps raw values only with `telemetry.content: true`.
- Machine-wide repo registry (`src/telemetry/registry.ts`): `<loopsync home>/repos.json`
  (`$LOOPSYNC_HOME` or `~/.local/share/loopsync`), `{schema: 1, repos: [{root, firstSeen,
  lastSeen}]}`, written atomically with mode 0600. `invokeAction` (every action, including
  `init`) calls `registerRepo` after the handler: it adds the main checkout root once (a
  `.loopsync/worktrees/` or linked worktree path resolves to the main root), then updates only
  `lastSeen`. Repos with `telemetry.enabled: false` are skipped. It never throws; a corrupt file
  is replaced with a fresh registry. Tests get a temp `LOOPSYNC_HOME` from
  `test/setup/loopsync-home.ts`.
- Role config (`src/config/roles.ts`, MASTER_SPEC Section 4): `resolveRoles` merges, highest
  first, a CLI override, repo `loopsync.json` `roles`, the active profile in
  `<loopsync home>/profiles.json` (`{active, profiles: {<name>: {roles}}}`),
  `<loopsync home>/config.json` (`{roles}`), and built-in defaults. A layer replaces only the
  fields it sets. `<loopsync home>/models.json` is an optional model catalog. The `profile`
  (`list`, `use <name>`) and `config` (`get <key>`, `set <key> <value>`, dotted keys) actions
  write these files atomically and only under the loopsync home. `wave` resolves the builder
  role through `resolveRoles`. The repeatable CLI flag is
  `--role <role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]`.
  The MCP `wave` tool takes `roles: string[]`. The `wave` `harness` input sets only the builder
  harness and loses to `--role builder=...`. `harness.model` sets the builder model at the repo
  layer only when `roles.builder.model` is absent. The default builder is `pi` with
  `deepseek-v4.1-flash`. A Claude builder model fails the wave before any worker starts; a
  Claude harness with a non-Claude model is allowed. Before launch, `wave` drops role fields
  that the resolved adapter does not support (at minimum `reasoningEffort`) and warns once for
  each field. Each `attempts.jsonl` record has `role`, `harness`, and `model`, and `provider`
  when set.
- `doctor` (`src/actions/doctor.ts`, `offline?`) returns `{ok, offline, checks}`; each check has
  `id`, `verdict` (`pass|fail|blocked|skipped|error`), and `detail`. Checks: `claude-oauth`
  (spawns claude with the harness env strip, reads the stream-json `system`/`init` line, then
  stops the child; `apiKeySource` `"none"` passes, another value fails, missing is blocked; 20 s
  timeout is an error), `codex-oauth` (`codex login status` mentions ChatGPT), `pi-cache-extension`
  (`<loopsync home>/pi-agent/extensions/pi-opencode-go-cache`), and `claude-settings-unchanged`
  (`$HOME/.claude/settings.json` mtime before and after the run). A missing binary is `skipped`;
  `--offline` skips the spawn checks. Binaries come from `LOOPSYNC_{CLAUDE,CODEX,PI}_BIN`.
  `ok` is false when a check is `fail` or `error`.
- An open MCP server keeps the old loopsync version after `update` until its session restarts.
- `.agents/skills/<name>/` — bundled agent skills installed by `loopsync init`, mirrored in
  `.claude/skills/`; commit them so worktree workers can load them.
- `.loopsync/` is always gitignored.
