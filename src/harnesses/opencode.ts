import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface OpencodeLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
}

/**
 * Exact argv for headless OpenCode.
 * `opencode run --help` documents the `run` subcommand (run with a message), `--format json`,
 * and `--model <provider/model>`. It documents no read-only or no-edit flag, so plan mode
 * cannot be enforced in argv; the wave guards still run after the worker exits.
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
  return {
    cmd: process.env.LOOPSYNC_OPENCODE_BIN || "opencode",
    args: buildOpencodeArgv(options),
  };
}

export const opencodeHarness: Harness = {
  name: "opencode",
  buildArgv: buildOpencodeHarnessArgv,
  launch(options) {
    return launchHarness(buildOpencodeHarnessArgv(options), options);
  },
};
