import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface PiLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
  inheritUserSettings?: boolean;
}

/**
 * Exact argv for headless Pi.
 * `pi --help` documents `-p/--print` (non-interactive), `--mode json` (JSON output),
 * `--no-session` (ephemeral), and `--model <pattern>`. Pi has no dedicated read-only
 * sandbox flag; plan mode enables only the `read` built-in tool through the `--tools`
 * allowlist, so edit/write/bash cannot run.
 *
 * Isolation from the user's personal Pi settings (flags verified against the installed Pi CLI).
 *
 * Can isolate:
 * - `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-themes`: skip the user's
 *   installed extensions, skills, prompt templates, and themes.
 * - `--no-context-files`: skip AGENTS.md/CLAUDE.md discovery; the worker prompt already embeds
 *   AGENTS.md.
 * - `--no-mcp`: skip the user's MCP servers.
 *
 * Cannot isolate: `~/.pi/agent/settings.json` (model defaults and similar) still loads.
 * Plan mode uses the built-in `read` tool, so it does not depend on any extension.
 *
 * Pi reads MCP servers only from `~/.pi/agent/mcp.json` and a trusted project `.pi/mcp.json`,
 * and `--no-mcp` disables them, so this harness cannot add loopsync's server per launch and
 * never writes MCP files. Pi workers verify through the CLI command in their prompt instead
 * (see `workerVerifyRule` in `mcp.ts`).
 */
export function buildPiArgv(options: PiLaunchOptions): string[] {
  const isolate = options.inheritUserSettings !== true;
  const args = ["-p", "--mode", "json", "--no-session"];
  if (isolate) {
    args.push(
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp"
    );
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.mode === "plan") {
    args.push("--tools", "read");
  }
  args.push(options.prompt);
  return args;
}

export function buildPiHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  return {
    cmd: process.env.LOOPSYNC_PI_BIN || "pi",
    args: buildPiArgv(options),
  };
}

export const piHarness: Harness = {
  name: "pi",
  buildArgv: buildPiHarnessArgv,
  launch(options) {
    return launchHarness(buildPiHarnessArgv(options), options);
  },
};
