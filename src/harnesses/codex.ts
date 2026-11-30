import { spawn } from "node:child_process";
import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface CodexLaunchOptions {
  prompt: string;
  cwd: string;
  /** `true` uses a read-only sandbox for planning; `false` allows workspace writes. */
  planning?: boolean;
  inheritUserSettings?: boolean;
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
 */
export function buildCodexArgv(options: CodexLaunchOptions): string[] {
  const isolate = options.inheritUserSettings !== true;
  return [
    "exec",
    ...(isolate ? ["--ignore-user-config", "--ignore-rules"] : []),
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
      inheritUserSettings: options.inheritUserSettings,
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
