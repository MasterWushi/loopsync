import { launchHarness } from "./launch.js";
import { opencodeConfigContent } from "./mcp.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface OpencodeLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
  inheritUserSettings?: boolean;
}

/**
 * Exact argv for headless OpenCode.
 * `opencode run --help` documents the `run` subcommand (run with a message), `--format json`,
 * and `--model <provider/model>`. It documents no read-only or no-edit flag, so plan mode
 * cannot be enforced in argv; the wave guards still run after the worker exits.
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
  const args = ["run", "--format", "json"];
  if (options.model) {
    args.push("--model", options.model);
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
      OPENCODE_CONFIG_CONTENT: opencodeConfigContent(options.extraMcpServers),
    },
  };
}

export const opencodeHarness: Harness = {
  name: "opencode",
  buildArgv: buildOpencodeHarnessArgv,
  launch(options) {
    return launchHarness(buildOpencodeHarnessArgv(options), options);
  },
};
