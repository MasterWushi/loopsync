import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface ClaudeLaunchOptions {
  prompt: string;
  cwd: string;
  mcpConfigPath: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  permissionMode?: string;
}

export interface ClaudeMcpConfigOptions {
  mcpCommand?: string;
  mcpArgs?: string[];
  directory?: string;
}

export interface ClaudeMcpConfig {
  path: string;
  directory: string;
}

/** Write a temporary MCP config that points Claude Code at the loopsync stdio server. */
export async function writeClaudeMcpConfig(
  options: ClaudeMcpConfigOptions = {}
): Promise<ClaudeMcpConfig> {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), "loopsync-mcp-")));
  const path = join(directory, "loopsync-mcp.json");
  const config = {
    mcpServers: {
      loopsync: {
        command: options.mcpCommand ?? "loopsync-mcp",
        args: options.mcpArgs ?? [],
      },
    },
  };
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return { path, directory };
}

/** Exact argv for `claude -p ...`; exported so tests never need to spawn Claude. */
export function buildClaudeArgv(options: ClaudeLaunchOptions): string[] {
  return [
    "-p",
    options.prompt,
    "--mcp-config",
    options.mcpConfigPath,
    "--permission-mode",
    options.permissionMode ?? "dontAsk",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(options.maxTurns ?? 25),
    "--max-budget-usd",
    String(options.maxBudgetUsd ?? 15),
  ];
}

export async function launchClaude(options: ClaudeLaunchOptions): Promise<number> {
  const binary = process.env.LOOPSYNC_CLAUDE_BIN || "claude";
  const args = buildClaudeArgv(options);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: options.cwd, stdio: "inherit", env: process.env });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Convenience: create a config, launch Claude, then remove the temporary config. */
export async function launchClaudeWithMcp(
  options: Omit<ClaudeLaunchOptions, "mcpConfigPath"> & ClaudeMcpConfigOptions
): Promise<number> {
  const config = await writeClaudeMcpConfig(options);
  try {
    return await launchClaude({ ...options, mcpConfigPath: config.path });
  } finally {
    await rm(config.directory, { recursive: true, force: true });
  }
}

/** Where the harness abstraction writes the temporary MCP config. */
export function claudeMcpConfigPath(mcpConfigDir: string): string {
  return join(mcpConfigDir, "loopsync-mcp.json");
}

export function buildClaudeHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  return {
    cmd: process.env.LOOPSYNC_CLAUDE_BIN || "claude",
    args: buildClaudeArgv({
      prompt: options.prompt,
      cwd: options.cwd,
      mcpConfigPath: claudeMcpConfigPath(options.mcpConfigDir),
      maxTurns: options.maxTurns,
      maxBudgetUsd: options.maxBudgetUsd,
      permissionMode: options.mode === "plan" ? "plan" : "dontAsk",
    }),
  };
}

export const claudeHarness: Harness = {
  name: "claude",
  buildArgv: buildClaudeHarnessArgv,
  async launch(options) {
    await mkdir(options.mcpConfigDir, { recursive: true });
    await writeClaudeMcpConfig({ directory: options.mcpConfigDir });
    return launchHarness(buildClaudeHarnessArgv(options), options);
  },
};
