# loopsync

An open-source, stack-agnostic, GitHub-native agent substrate: CLI + MCP server + skill/spec engine.

loopsync does not run models. It gives Claude Code repo isolation, closed-loop verification,
durable on-disk state, and GitHub lifecycle automation.

Claude Code is the only supported harness. The Codex CLI, Pi, and OpenCode harnesses are frozen:
they still work and stay tested, but they are experimental and get no new features.

Status: **Weekend MVP done; V1 built; V2 verification tiers (Tier 2 preview, engine review step) built.** See [`docs/BUILD_SPEC.md`](docs/BUILD_SPEC.md) and [`docs/V1_DESIGN.md`](docs/V1_DESIGN.md).

## Primitives

Each one is exposed as a CLI subcommand and as an MCP tool.

| Command | Purpose |
| :--- | :--- |
| `loopsync probe` | Detect the ecosystem and Tier 1 checks; report git base metadata |
| `loopsync init [--force] [--commit] [--verify] [--ready]` | Detect the stack and CI hints; scaffold `AGENTS.md`, `CLAUDE.md`, `loopsync.json`, and `.mcp.json` |
| `loopsync update [--check] [--auto] [--version <v>]` | Install a newer release from the source repo; `loopsync-mcp` checks daily |
| `loopsync rollback [--to <v>]` | Switch back to a previously installed release |
| `loopsync start (--issue <N> \| --prompt "<text>")` | Start from an issue or a natural-language request; create an isolated worktree and run state |
| `loopsync verify` | Run Tier 1 checks, drift check, protected-path guard; write a receipt |
| `loopsync drift` | Side-effect-free `git merge-tree` drift check |
| `loopsync pr` | Require a passing receipt for `HEAD`, then open a Draft PR |
| `loopsync clean --run-id <id> [--force]` | Remove the run worktree, run directory, and merged run branch; `--force` discards uncommitted worktree changes and deletes an unmerged branch |
| `loopsync land --run-id <id> --review '<json>' [--keep]` | Merge a verified, reviewed run into the local base branch by fast-forward; rebases and re-verifies when the base moved; never pushes |
| `loopsync wave --run-id <id> [--role <role>=<harness>:<model>]` | Run one wave: parallel workers in isolated worktrees, integrate, verify the candidate |
| `loopsync reviews --run-id <id>` | Fetch unresolved PR review threads (GraphQL) |
| `loopsync ci --run-id <id> [--rerun-infra]` | Fetch failed CI logs; rerun infra failures once |
| `loopsync receipt [--sha <sha>] [--wave <n>]` | Show a past verification receipt as a Markdown table |
| `loopsync preview [--update-baseline]` | Tier 2: start the preview server, capture ARIA snapshots, screenshots, console errors; `--update-baseline` writes ARIA baselines |
| `loopsync baseline [--ref <base>]` | Record existing Tier 1 failures so `verify` subtracts them |
| `loopsync loops list` / `loops run <name>` | Run the issue loops defined in `LOOPS.md` |
| `loopsync task list` / `add` / `set` / `retry` / `budget` | List, add, edit, retry, or budget a run's `tasks.json` |

`wave` sets role routing with the repeatable flag
`--role <role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]`.
The MCP `wave` tool takes the same values as `roles: string[]`.
Precedence, highest first: CLI `--role`, repo `loopsync.json` `roles`, active profile, global
config, and built-in defaults. The default builder is `claude` with `deepseek-v4.1-flash`,
falling back to `pi` with the same model. The default reviewer is `claude` with
`deepseek-v4.1-flash` and tool profile `reviewer_readonly`, falling back to `pi` with the same
model via `opencode-go`.
The `harness` input sets only the builder harness and loses to `--role builder=...`.
`harness.model` still sets the builder model when repo `roles.builder.model` is absent.
A Claude builder model stops the wave before any worker starts. A Claude harness with a
non-Claude model is allowed. A resolved `reasoningEffort` reaches harnesses that support it;
an unsupported value is dropped with a warning.

Built-in profiles `claude-deepseek`, `pi-deepseek`, and `opus` ship in code. `loopsync profile use <name>`
activates one, `loopsync profile list` shows them beside your own profiles, and a user profile with the
same name wins. `loopsync doctor` also runs a role preflight: each role's harness binary, OAuth source,
model catalog entry, and the reviewer's read-only session rule.

`loopsync init` also installs the five bundled agent skills into `.agents/skills/` and mirrors
them into `.claude/skills/` as relative symlinks (or copies the skill tree when symlinks are
unavailable). Commit them so worktree workers can load them. loopsync owns these files: a
later `init` run updates each skill file whose content changed, so do not edit them by hand.

`init` writes a managed loopsync block into `AGENTS.md` and `CLAUDE.md`, delimited by
`<!-- loopsync:start -->` and `<!-- loopsync:end -->`. The block tells the agent to route every
code request, including one-line fixes, through the `loopsync-run` skill and never to edit the
main checkout directly. An existing file keeps all text outside the markers: `init` appends the
block when it is missing and replaces only the block when it differs. A re-run leaves an
identical block alone. When the two paths resolve to the same file (for example `AGENTS.md` is a
symlink to `CLAUDE.md`), `init` edits it once and reports that file's path so `--commit` stages
it. A file with only one marker gets a warning and stays unchanged. `--force` regenerates both
files from the templates, which include the block.

`init` also registers loopsync's MCP server in `.mcp.json` as
`mcpServers.loopsync = { "command": "loopsync-mcp", "args": [] }`. It merges into an existing
file and keeps every other server and key. An existing `loopsync` entry is left unchanged
unless `--force`; invalid JSON is never overwritten and is reported as a warning. `--commit`
includes `.mcp.json` with the other files `init` wrote.

### Starting from a request

```bash
loopsync start --prompt "Add a --json flag to the status command" \
  --title "Add JSON flag" \
  --criteria '["status --json prints JSON","Docs mention the flag"]'
```

`start` takes exactly one of `--issue <N>` or `--prompt "<text>"`. Prompt mode does not fetch a
GitHub issue; it resolves the default branch from the repo config or git. The title defaults to
the first line of the prompt (at most
72 characters), and the run id defaults to `task-<slug>`; if that run directory exists, `-2`,
`-3`, ... is appended. The branch is `loopsync/<run-id>` for prompt runs and
`loopsync/issue-<n>` for issue runs. On the CLI, array options accept a JSON array string, for
example `--criteria '["first","second"]'`; MCP clients pass a real array. Without `--criteria`,
issue runs use the issue checklist and prompt runs use one default criterion.

`--pr <N>` is an optional extra guard: `start` aborts (exit code 40) when PR N is a fork PR.
It does not replace `--issue` or `--prompt`; start still requires one of them.

Prompt and issue runs use the same base rule. `start` branches from the local `<base>` branch when
it exists and `origin/<base>` is an ancestor of it (or `origin/<base>` does not exist), so
unpushed local commits are part of the run. When local `<base>` is ahead of `origin/<base>`, start
also warns that a PR from the run will include those commits. When local `<base>` has diverged
from `origin/<base>`, start branches from `origin/<base>` and warns that the local branch
diverged. With no local `<base>`, it uses `origin/<base>`. `RunState.baseSha` records the actual
start point, so `verify` and the drift guard compare against the same commit the run branched
from.

### Landing and cleanup

`land` merges a run into the local base branch only after a passing independent review
(`--review '{"passed":true,"reviewer":"alice","summary":"..."}'` on the CLI) and a passing
receipt for the worktree `HEAD`. If the base branch moved, `land` rebases the run branch inside
the worktree, runs `verify` again, and requires it to pass. It then fast-forwards the local base
branch: it runs `git merge --ff-only` in the main checkout when the base is checked out there,
uses a compare-and-swap `git update-ref` when the base is not checked out, and refuses when
another worktree has it checked out. It records `status: "landed"`, `landedSha`, and the review
in run state, keeps `.loopsync/runs/<id>/` as the audit trail, and removes the worktree and the
merged run branch unless `--keep` is set. It never pushes.

`clean` removes a run's worktree, its `.loopsync/runs/<id>/` directory, and its branch when the
branch is merged into the run's local base branch. It refuses a worktree with uncommitted changes
unless `--force` is set; `--force` also deletes an unmerged run branch. It never touches paths
outside `.loopsync/` and never the main checkout.

### One-command onboarding

```bash
loopsync init --ready
```

`--ready` is shorthand for `--commit --verify`. It runs `init`, then a scoped commit, then
`probe` and `verify`, and prints a summary: files written and skipped, the commit SHA, the
detected ecosystem and checks, and the verify result.

- `--commit` stages and commits only the paths `init` created or overwrote, with the message
  `chore: initialize loopsync substrate`. It never runs `git add -A`. It uses
  `git commit --only -- <paths>`, so unrelated dirty or pre-staged files stay untouched.
  If the repo ignores a path, init writes it but does not
  commit it (for example an untracked `CLAUDE.md` or a local `.mcp.json`). The only
  exception is the bundled skill files under `.agents/skills/` and `.claude/skills/`: init
  force-adds them with `git add -f`, because worktree workers can load skills only from
  git. Each ignored path is reported as a warning. When nothing changed, it skips the commit and reports `committed: false`.
- `--verify` runs `probe` and `verify` against the repo root and adds both results to the
  output. The command exits non-zero when `verify` fails; the init and commit results are still
  reported.

## Updates

Install once from a clone with `loopsync update`. It fetches the source repo into
`$LOOPSYNC_HOME` (default `~/.local/share/loopsync`), builds the highest strict `vX.Y.Z` tag in
`releases/`, smoke-tests it, points `current` at it, and links `loopsync` and `loopsync-mcp`
into `$LOOPSYNC_BIN_DIR` (default `~/.local/bin`). No prereleases, branch builds, or pushes.

- `loopsync-mcp` checks once a day and auto installs a new tag only after it has been seen for
  24 hours. `LOOPSYNC_AUTO_UPDATE=on|check-only|off` controls this; `off` disables the check
  too. `LOOPSYNC_UPDATE_COOLDOWN_HOURS` overrides the wait. Worker sessions never update.
- `loopsync update --version vX.Y.Z` pins a release (including an older one).
  `loopsync rollback [--to vX.Y.Z]` switches back; auto update will not reinstall the
  rolled-back-from tag.
- `loopsync start` moves the repo's bundled skills and existing managed loopsync block to the
  installed version when the base checkout is clean, then commits only those files. Otherwise
  it warns and leaves the checkout alone.
- Maintainers: `npm run release -- X.Y.Z` checks, tests, builds, bumps, commits, and tags.
  It never pushes; run the printed `git push origin main vX.Y.Z` after approval.
  `LOOPSYNC_UPDATE_SOURCE` overrides the default `origin` remote.

## Loops

Commit a `LOOPS.md` file. Each `## <name>` section has a fenced `yaml` block and free Markdown
that is appended to the worker prompt:

````markdown
## fix
```yaml
trigger: { label: "loopsync:fix" }
harness: claude
maxIssues: 1
```

Prefer the smallest change. Never merge.
````

```bash
loopsync loops list
loopsync loops run fix --dry-run
loopsync loops run fix
```

A run is sequential per issue: `start`, waves until every task is done, `verify`, then a Draft
PR. It stops at the first circuit-breaker trip and never merges.

## Worktree dependencies

A new worktree has no `node_modules` or `.venv`, so loopsync links the main checkout's dependency
directory into every worktree it creates (Node: `node_modules`, Python: `.venv`). The link is
recorded in `<git-common-dir>/info/exclude`, so `git status` stays clean and no tracked file changes.
Override or extend the setup in `loopsync.json`:

```json
{
  "worktree": {
    "setup": {
      "linkPaths": ["node_modules", ".venv"],
      "commands": [{ "id": "install", "cmd": "npm ci", "timeoutSec": 600 }]
    }
  }
}
```

A configured `linkPaths` list replaces the ecosystem defaults; paths missing from the main checkout
are skipped. Setup commands run in the new worktree through the Tier 1 runner: output is redacted
and loudly truncated, the full log stays under `.loopsync/`, and a non-zero exit fails the operation
with the command id, exit code, and log path.

The Tier 1 runner (checks and setup commands) runs each command non-interactively: stdin is
closed and `CI=true` is set, so watch modes and prompts cannot hang. A check can override this
with an `env` map, for example `{ "id": "test", "cmd": "npm test", "env": { "CI": "false" } }`.

A check can also set `quick`, a faster command for worker attempts, for example
`"quick": "npx vitest related --run {changedFiles}"`. `{changedFiles}` becomes the files changed
against the run base (committed, working-tree, and untracked), each single-quoted for the shell.
`verify` runs quick commands inside workers (`LOOPSYNC_WORKER=1`) and in the in-wave candidate
verify; elsewhere the default is full, and `verify` takes `mode: "quick" | "full"`. The full `cmd`
runs instead when nothing changed, a changed file matches `verification.quickFullSuitePatterns`
(lockfiles, `package.json`, tsconfig and test-runner configs, `loopsync.json`, and similar), a
changed file was deleted, or more than 200 files changed. Results and receipts record `mode`,
`changedFileCount`, and `fullReason`. `land` never lands on quick checks alone: when the HEAD
receipt has a quick check, it runs a full verify first and lands nothing if it fails. `loopsync
init` adds a `vitest related` quick command to the `test` check of vitest projects.

## Configuration

`loopsync.json` or `loopsync.yaml` at the repo root overrides detection and guards. For example:

```json
{
  "harness": { "inheritUserSettings": false }
}
```

`harness.inheritUserSettings` defaults to `false`: headless workers load only loopsync's MCP
server plus the MCP servers of the tools selected by `harness.toolPruning` (from
`harness.toolPruning.mcpServers` or the repo's `.mcp.json`), not your personal CLI settings, MCP
servers, hooks, plugins, output styles, or global instruction files. Claude Code, Codex, and
OpenCode receive those servers in their own launch config; Pi reads MCP only from config files,
so Pi workers run `loopsync verify` in the shell instead. Set it to `true` to let workers inherit
them. See [`docs/V1_DESIGN.md`](docs/V1_DESIGN.md) section 10 for the per-harness flags and
remaining gaps.

`circuitBreakers.maxRunUsd` reaches only the Claude harness: Codex, Pi, and OpenCode have no
USD flag. The wall-clock limits (`maxTaskWallClockSec` and `maxRunWallClockSec`) apply to every
harness. There is no turn cap.

## V2 verification

All V2 sections in `loopsync.json` are optional; `review.mode` defaults to `shadow` and the
rest are disabled by default:

| Key | Purpose |
| :--- | :--- |
| `wave.fanoutStaggerMs` | Delay between worker starts (default `5000`) so worker 1 warms the prompt cache |
| `verification.tier2` | Preview server + `playwright-cli` captures (`previewCmd`, `readyUrl`, `routes`, `capture`) |
| `review.mode` | Engine review after a passing wave gate: `off`, `shadow` (default; records the verdict, never blocks), or `gated` (only `approve` advances) |
| `verification.extractor` | System 1 failure extraction for logs over `toolOutputMaxChars` |
| `harness.toolPruning` | Router that selects relevant `customTools` for each worker when there are more than `threshold`; selected servers come from `mcpServers` or `.mcp.json` |

After a passing wave gate, the engine review step runs the `reviewer` role in a new read-only
(`plan` mode) session with none of the builder's context. It works in a separate detached
worktree at the gated commit and reads only `SPEC.md` acceptance criteria, the task list, and
`git diff <base>..<gated sha>`, then returns per-criterion pass/fail plus a verdict.

`review.mode` defaults to `shadow`, which records the verdict and never blocks. `gated` advances
only on `approve`; any other verdict rolls back the candidate and fails the wave's tasks with a
`review:` reason. In `gated` mode only `approve` advances, so `block`, `error`, and `skipped` (no
`SPEC.md` or no acceptance criteria) all roll back the wave and fail its tasks with a `review:`
reason. `off` skips the step. The verdict is stored in run state as `engineReview`, on
the wave result as `review`, and in telemetry as the `review.verdict` event.

`loopsync preview --update-baseline` copies each captured `<slug>.aria.yml` into
`verification.tier2.baselineDir` (default `.loopsync/baselines/tier2`) and skips ARIA-diff
warnings for those routes. The baseline directory must resolve inside the repository.

## Development

```bash
npm install
npm run typecheck && npm test && npm run build
```

See [`AGENTS.md`](AGENTS.md) for the contributor map and [`INVARIANTS.md`](INVARIANTS.md) for hard rules.
