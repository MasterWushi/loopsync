import { OPENCODE_CAPABILITIES } from "./capabilities.js";
import { launchHarness } from "./launch.js";
import { opencodeConfigContent, type McpServerDefinitions } from "./mcp.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

/** One OpenCode V2 permission rule. */
export interface OpencodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/**
 * Explicit deny rules for every OpenCode worker. `--auto` approves anything not denied, so
 * these rules are mandatory (docs/MASTER_SPEC.md Section 3).
 */
export const OPENCODE_DENY_PERMISSIONS: readonly OpencodePermissionRule[] = [
  { action: "shell", resource: "git push *", effect: "deny" },
  { action: "shell", resource: "rm *", effect: "deny" },
];

/** `OPENCODE_CONFIG_CONTENT`: the MCP servers plus the V2 `permissions` deny rules. */
export function opencodeWorkerConfigContent(extraServers?: McpServerDefinitions): string {
  const config = JSON.parse(opencodeConfigContent(extraServers)) as Record<string, unknown>;
  return JSON.stringify({
    ...config,
    permissions: OPENCODE_DENY_PERMISSIONS.map((rule) => ({ ...rule })),
  });
}

export interface OpencodeLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
  /** Provider prefix for a bare model name (`--model <provider>/<model>`). */
  provider?: string;
  inheritUserSettings?: boolean;
}

/**
 * Exact argv for headless OpenCode.
 * `opencode run --help` documents the `run` subcommand (run with a message), `--format json`,
 * and `--model <provider/model>`. It documents no read-only or no-edit flag, so plan mode
 * cannot be enforced in argv; the wave guards still run after the worker exits.
 * `--auto` approves every permission that is not explicitly denied, so the harness always
 * sends `OPENCODE_DENY_PERMISSIONS` in `OPENCODE_CONFIG_CONTENT`.
 *
 * Isolation from the user's personal OpenCode settings (verified with OpenCode 2.4.3
 * `opencode run`). `opencode run` has no isolation flags, so isolation uses the environment:
 * - `OPENCODE_DISABLE_CLAUDE_CODE=1` stops OpenCode reading `~/.claude/CLAUDE.md`, Claude
 *   skills, and the Claude Code prompt.
 *
 * Cannot isolate: the global `~/.config/opencode` config (MCP servers, agents, AGENTS.md)
 * still loads. There is no flag, and moving config directories risks breaking auth.
 * loopsync's MCP server (and pruned stdio repo servers) are always passed in
 * `OPENCODE_CONFIG_CONTENT`, which OpenCode merges over the other config sources. Only stdio
 * servers convert; url servers are skipped.
 */
export function buildOpencodeArgv(options: OpencodeLaunchOptions): string[] {
  const args = ["run", "--format", "json", "--auto"];
  if (options.model) {
    const model =
      options.provider && !options.model.includes("/")
        ? `${options.provider}/${options.model}`
        : options.model;
    args.push("--model", model);
  }
  args.push(options.prompt);
  return args;
}

export function buildOpencodeHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  const isolate = options.inheritUserSettings !== true;
  return {
    cmd: process.env.LOOPSYNC_OPENCODE_BIN || "opencode",
    args: buildOpencodeArgv(options),
    env: {
      ...(isolate ? { OPENCODE_DISABLE_CLAUDE_CODE: "1" } : {}),
      OPENCODE_CONFIG_CONTENT: opencodeWorkerConfigContent(options.extraMcpServers),
    },
    stdin: "ignore",
  };
}

export const opencodeHarness: Harness = {
  name: "opencode",
  capabilities: OPENCODE_CAPABILITIES,
  buildArgv: buildOpencodeHarnessArgv,
  launch(options) {
    return launchHarness(buildOpencodeHarnessArgv(options), options);
  },
};
