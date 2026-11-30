# loopsync

An open-source, stack-agnostic, GitHub-native agent substrate: CLI + MCP server + skill/spec engine.

loopsync does not run models. It gives any coding harness (Claude Code, Codex CLI, Pi, OpenCode)
repo isolation, closed-loop verification, durable on-disk state, and GitHub lifecycle automation.

Status: **Weekend MVP done; V1 built.** See [`docs/BUILD_SPEC.md`](docs/BUILD_SPEC.md) and [`docs/V1_DESIGN.md`](docs/V1_DESIGN.md).

## Primitives

Each one is exposed as a CLI subcommand and as an MCP tool.

| Command | Purpose |
| :--- | :--- |
| `loopsync probe` | Detect the ecosystem and Tier 1 checks; report git base metadata |
| `loopsync start --issue <N>` | Fetch the issue, create an isolated worktree, init run state |
| `loopsync verify` | Run Tier 1 checks, drift check, protected-path guard; write a receipt |
| `loopsync drift` | Side-effect-free `git merge-tree` drift check |
| `loopsync pr` | Require a passing receipt for `HEAD`, then open a Draft PR |
| `loopsync wave --run-id <id>` | Run one wave: parallel workers in isolated worktrees, integrate, verify the candidate |
| `loopsync reviews --run-id <id>` | Fetch unresolved PR review threads (GraphQL) |
| `loopsync ci --run-id <id> [--rerun-infra]` | Fetch failed CI logs; rerun infra failures once |
| `loopsync baseline [--ref <base>]` | Record existing Tier 1 failures so `verify` subtracts them |
| `loopsync loops list` / `loops run <name>` | Run the issue loops defined in `LOOPS.md` |
| `loopsync task list` / `add` / `set` / `retry` / `budget` | List, add, edit, retry, or budget a run's `tasks.json` |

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

## Configuration

`loopsync.json` or `loopsync.yaml` at the repo root overrides detection and guards. For example:

```json
{
  "harness": { "inheritUserSettings": false }
}
```

`harness.inheritUserSettings` defaults to `false`: headless workers load only loopsync's MCP
server, not your personal CLI settings, MCP servers, hooks, plugins, output styles, or global
instruction files. Set it to `true` to let workers inherit them. See
[`docs/V1_DESIGN.md`](docs/V1_DESIGN.md) section 10 for the per-harness flags and remaining gaps.

## Development

```bash
npm install
npm run typecheck && npm test && npm run build
```

See [`AGENTS.md`](AGENTS.md) for the contributor map and [`INVARIANTS.md`](INVARIANTS.md) for hard rules.
