import { spawn } from "node:child_process";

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
