import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface PiLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
}

/**
 * Exact argv for headless Pi.
 * `pi --help` documents `-p/--print` (non-interactive), `--mode json` (JSON output),
 * `--no-session` (ephemeral), and `--model <pattern>`. Pi has no dedicated read-only
 * sandbox flag; plan mode enables only the `read` built-in tool through the `--tools`
 * allowlist, so edit/write/bash cannot run.
 */
export function buildPiArgv(options: PiLaunchOptions): string[] {
  const args = ["-p", "--mode", "json", "--no-session"];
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
