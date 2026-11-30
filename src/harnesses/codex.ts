import { launchHarness } from "./launch.js";
import { codexMcpConfigArgs, convertMcpServers, type McpServerDefinitions } from "./mcp.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface CodexLaunchOptions {
  prompt: string;
  /** `true` uses a read-only sandbox for planning; `false` allows workspace writes. */
  planning?: boolean;
  inheritUserSettings?: boolean;
  /** Additional MCP servers selected by tool pruning. `loopsync` always wins. */
  extraMcpServers?: McpServerDefinitions;
}

/**
 * Exact argv for `codex exec ...`; exported so tests never need to spawn Codex.
 *
 * Isolation from the user's personal Codex settings (verified with Codex CLI 0.172.0 `codex exec`).
 *
 * Can isolate:
 * - `--ignore-user-config` skips `$CODEX_HOME/config.toml`, so the user's MCP servers and
 *   profiles are not loaded. Auth still uses CODEX_HOME.
 * - `--ignore-rules` skips user and project execpolicy `.rules` files.
 *
 * Cannot isolate: the global `$CODEX_HOME/AGENTS.md` still loads (no flag), and pointing
 * CODEX_HOME elsewhere breaks auth.
 *
 * loopsync's MCP server (and the pruned repo servers) are added as `-c mcp_servers.<name>...`
 * overrides. Verified on 0.172.0: these apply even with `--ignore-user-config`, and Codex MCP
 * servers run outside the sandbox. Only stdio servers convert; url servers are skipped.
 */
export function buildCodexArgv(options: CodexLaunchOptions): string[] {
  const isolate = options.inheritUserSettings !== true;
  const { servers } = convertMcpServers(options.extraMcpServers);
  return [
    "exec",
    ...(isolate ? ["--ignore-user-config", "--ignore-rules"] : []),
    "--sandbox",
    options.planning ? "read-only" : "workspace-write",
    "--json",
    ...codexMcpConfigArgs(servers),
    options.prompt,
  ];
}

export function buildCodexHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  return {
    cmd: process.env.LOOPSYNC_CODEX_BIN || "codex",
    args: buildCodexArgv({
      prompt: options.prompt,
      planning: options.mode === "plan",
      inheritUserSettings: options.inheritUserSettings,
      ...(options.extraMcpServers ? { extraMcpServers: options.extraMcpServers } : {}),
    }),
  };
}

export const codexHarness: Harness = {
  name: "codex",
  buildArgv: buildCodexHarnessArgv,
  launch(options) {
    return launchHarness(buildCodexHarnessArgv(options), options);
  },
};
