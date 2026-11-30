import { spawn } from "node:child_process";
import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface CodexLaunchOptions {
  prompt: string;
  cwd: string;
  /** `true` uses a read-only sandbox for planning; `false` allows workspace writes. */
  planning?: boolean;
}

/** Exact argv for `codex exec ...`; exported so tests never need to spawn Codex. */
export function buildCodexArgv(options: CodexLaunchOptions): string[] {
  return [
    "exec",
    "--sandbox",
    options.planning ? "read-only" : "workspace-write",
    "--json",
    options.prompt,
  ];
}

export async function launchCodex(options: CodexLaunchOptions): Promise<number> {
  const binary = process.env.LOOPSYNC_CODEX_BIN || "codex";
  const args = buildCodexArgv(options);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: options.cwd, stdio: "inherit", env: process.env });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export function buildCodexHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  return {
    cmd: process.env.LOOPSYNC_CODEX_BIN || "codex",
    args: buildCodexArgv({
      prompt: options.prompt,
      cwd: options.cwd,
      planning: options.mode === "plan",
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
