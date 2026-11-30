import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchHarness } from "./launch.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface ClaudeLaunchOptions {
  prompt: string;
  cwd: string;
  mcpConfigPath: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  permissionMode?: string;
  allowedTools?: readonly string[];
  inheritUserSettings?: boolean;
  /** Pruned custom tools appended to the base allowlist (work mode only). */
  extraAllowedTools?: readonly string[];
}

export interface ClaudeMcpConfigOptions {
  mcpCommand?: string;
  mcpArgs?: string[];
  directory?: string;
  /** Additional MCP servers selected by tool pruning. `loopsync` always wins. */
  extraServers?: Record<string, Record<string, unknown>>;
}

export interface ClaudeMcpConfig {
  path: string;
  directory: string;
}

/**
 * Start the MCP server from this same loopsync build when it exists (works without a global
 * install); fall back to `loopsync-mcp` on PATH (for example when run from source with tsx).
 */
function defaultMcpServerCommand(): { command: string; args: string[] } {
  const builtServer = fileURLToPath(new URL("../bin/loopsync-mcp.js", import.meta.url));
  if (existsSync(builtServer)) {
    return { command: process.execPath, args: [builtServer] };
  }
  return { command: "loopsync-mcp", args: [] };
}

/** loopsync MCP tools a worker may use; tool pruning never removes these in work phase. */
export const CORE_LOOPSYNC_TOOLS = [
  "mcp__loopsync__probe",
  "mcp__loopsync__verify",
  "mcp__loopsync__drift",
] as const;

/**
 * Tools a headless `dontAsk` worker may use: file edits, read-only git, and loopsync MCP.
 * loopsync itself commits the worker's changes.
 * Anything else (push, reset, network) is denied by Claude Code's permission system.
 */
export const CLAUDE_WORKER_ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  ...CORE_LOOPSYNC_TOOLS,
] as const;

/**
 * Write a temporary MCP config that points Claude Code at the loopsync stdio server
 * plus the MCP servers of the pruned custom tools. The file is private (0600) because
 * server definitions may carry env values.
 */
export async function writeClaudeMcpConfig(
  options: ClaudeMcpConfigOptions = {}
): Promise<ClaudeMcpConfig> {
  const directory = options.directory ?? (await mkdtemp(join(tmpdir(), "loopsync-mcp-")));
  await mkdir(directory, { recursive: true });
  const path = join(directory, "loopsync-mcp.json");
  const extra = { ...(options.extraServers ?? {}) };
  delete extra.loopsync;
  const config = {
    mcpServers: {
      ...extra,
      loopsync: {
        ...(options.mcpCommand
          ? { command: options.mcpCommand, args: options.mcpArgs ?? [] }
          : defaultMcpServerCommand()),
      },
    },
  };
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
  return { path, directory };
}

/**
 * Exact argv for `claude -p ...`; exported so tests never need to spawn Claude.
 *
 * Isolation from the user's personal Claude Code settings (verified with Claude Code 2.1.332).
 *
 * Can isolate:
 * - `--setting-sources project,local` skips the user settings source, so the user's
 *   `~/.claude/settings.json`, MCP servers, hooks, custom output style, and `~/.claude/CLAUDE.md`
 *   are not loaded.
 * - `--strict-mcp-config` makes only the servers in `--mcp-config` (the loopsync server) load.
 *
 * Cannot isolate: managed/policy settings and plugins still appear.
 *
 * Do not use `--bare`: it disables OAuth/keychain auth and only accepts ANTHROPIC_API_KEY.
 * Do not use `--safe-mode`: it also drops the `--mcp-config` loopsync server and kept the
 * user's output style in a real test.
 */
export function buildClaudeArgv(options: ClaudeLaunchOptions): string[] {
  const allowedTools = [
    ...new Set([...(options.allowedTools ?? []), ...(options.extraAllowedTools ?? [])]),
  ];
  const isolate = options.inheritUserSettings !== true;
  return [
    "-p",
    options.prompt,
    "--mcp-config",
    options.mcpConfigPath,
    ...(isolate ? ["--setting-sources", "project,local", "--strict-mcp-config"] : []),
    "--permission-mode",
    options.permissionMode ?? "dontAsk",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-turns",
    String(options.maxTurns ?? 25),
    "--max-budget-usd",
    String(options.maxBudgetUsd ?? 15),
    ...(allowedTools.length ? ["--allowedTools", allowedTools.join(",")] : []),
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
      inheritUserSettings: options.inheritUserSettings,
      ...(options.mode === "plan"
        ? {}
        : {
            allowedTools: CLAUDE_WORKER_ALLOWED_TOOLS,
            extraAllowedTools: options.extraAllowedTools,
          }),
    }),
  };
}

export const claudeHarness: Harness = {
  name: "claude",
  buildArgv: buildClaudeHarnessArgv,
  async launch(options) {
    await mkdir(options.mcpConfigDir, { recursive: true });
    await writeClaudeMcpConfig({
      directory: options.mcpConfigDir,
      ...(options.extraMcpServers ? { extraServers: options.extraMcpServers } : {}),
    });
    return launchHarness(buildClaudeHarnessArgv(options), options);
  },
};
