# loopsync

An open-source, stack-agnostic, GitHub-native agent substrate: CLI + MCP server + skill/spec engine.

loopsync does not run models. It gives any coding harness (Claude Code, Codex CLI, Pi, OpenCode)
repo isolation, closed-loop verification, durable on-disk state, and GitHub lifecycle automation.

Status: **Weekend MVP in progress.** See [`docs/BUILD_SPEC.md`](docs/BUILD_SPEC.md).

## Primitives

Each one is exposed as a CLI subcommand and as an MCP tool.

| Command | Purpose |
| :--- | :--- |
| `loopsync probe` | Detect the ecosystem and Tier 1 checks; report git base metadata |
| `loopsync start --issue <N>` | Fetch the issue, create an isolated worktree, init run state |
| `loopsync verify` | Run Tier 1 checks, drift check, protected-path guard; write a receipt |
| `loopsync drift` | Side-effect-free `git merge-tree` drift check |
| `loopsync pr` | Require a passing receipt for `HEAD`, then open a Draft PR |

## Development

```bash
npm install
npm run typecheck && npm test && npm run build
```

See [`AGENTS.md`](AGENTS.md) for the contributor map and [`INVARIANTS.md`](INVARIANTS.md) for hard rules.
