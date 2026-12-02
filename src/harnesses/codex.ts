import { CODEX_CAPABILITIES } from "./capabilities.js";
import { launchHarness } from "./launch.js";
import { codexMcpConfig, convertMcpServers, type McpServerDefinitions } from "./mcp.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface CodexLaunchOptions {
  prompt: string;
  /** `true` uses a read-only sandbox for planning; `false` allows workspace writes. */
  planning?: boolean;
  inheritUserSettings?: boolean;
  /** Reasoning effort for `-c model_reasoning_effort=...`; absent leaves the Codex default. */
  reasoningEffort?: string;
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
 * Server env values stay out of argv: `env_vars = ["KEY", ...]` forwards them from the Codex
 * process environment, which the harness launcher fills in through `HarnessCommand.env`.
 * `buildCodexArgv` returns args only, so a caller that wants forwarded env must use the
 * harness launcher.
 */
export function buildCodexArgv(options: CodexLaunchOptions): string[] {
  return buildCodexSpawn(options).args;
}

function buildCodexSpawn(options: CodexLaunchOptions): {
  args: string[];
  env: Record<string, string>;
} {
  const isolate = options.inheritUserSettings !== true;
  const { servers } = convertMcpServers(options.extraMcpServers);
  const mcp = codexMcpConfig(servers);
  return {
    args: [
      "exec",
      ...(isolate ? ["--ignore-user-config", "--ignore-rules"] : []),
      "--sandbox",
      options.planning ? "read-only" : "workspace-write",
      "--json",
      ...(options.reasoningEffort
        ? ["-c", `model_reasoning_effort=${options.reasoningEffort}`]
        : []),
      ...mcp.args,
      options.prompt,
    ],
    env: mcp.env,
  };
}

/** API key variables removed from every Codex child: Codex runs on its ChatGPT OAuth session. */
export const CODEX_ENV_STRIP = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;

export function buildCodexHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  const spawnConfig = buildCodexSpawn({
    prompt: options.prompt,
    planning: options.mode === "plan",
    inheritUserSettings: options.inheritUserSettings,
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.extraMcpServers ? { extraMcpServers: options.extraMcpServers } : {}),
  });
  return {
    cmd: process.env.LOOPSYNC_CODEX_BIN || "codex",
    args: spawnConfig.args,
    ...(Object.keys(spawnConfig.env).length > 0 ? { env: spawnConfig.env } : {}),
    envStrip: [...CODEX_ENV_STRIP],
    stdin: "ignore",
  };
}

export const codexHarness: Harness = {
  name: "codex",
  capabilities: CODEX_CAPABILITIES,
  buildArgv: buildCodexHarnessArgv,
  launch(options) {
    return launchHarness(buildCodexHarnessArgv(options), options);
  },
};
