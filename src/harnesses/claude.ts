import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeClaudeWorkerSettings } from "../telemetry/claude-config.js";
import { CLAUDE_CAPABILITIES } from "./capabilities.js";
import { launchHarness } from "./launch.js";
import { defaultMcpServerCommand } from "./mcp.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface ClaudeLaunchOptions {
  prompt: string;
  cwd: string;
  mcpConfigPath: string;
  maxBudgetUsd?: number;
  permissionMode?: string;
  allowedTools?: readonly string[];
  inheritUserSettings?: boolean;
  /** Pruned custom tools appended to the base allowlist (work mode only). */
  extraAllowedTools?: readonly string[];
  /** Model id for `--model`; absent leaves the Claude Code default. */
  model?: string;
  /** Settings file passed as `--settings` (the per-worker file, or telemetry hooks). */
  settingsPath?: string;
}

/** API key variables removed from every Claude child: loopsync is OAuth-only. */
export const CLAUDE_ENV_STRIP = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

/** Env for an isolated Claude worker: no claude.ai MCP connectors, no auto-memory. */
export const CLAUDE_ISOLATION_ENV: Readonly<Record<string, string>> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};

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
  "Bash(rg:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  ...CORE_LOOPSYNC_TOOLS,
] as const;

/** Prompt-equivalent command prefix, suitable for a Claude Code `Bash(<prefix>:*)` rule. */
function commandPrefix(command: string | undefined): string {
  const text = command?.split("{")[0]?.trim() ?? "";
  if (!text) {
    return "";
  }
  const words = text.split(/\s+/);
  const [first, second, third] = words;
  if ((first === "npx" || first === "bunx") && second) {
    return `${first} ${second}`;
  }
  if (
    (first === "pnpm" || first === "npm" || first === "yarn") &&
    (second === "exec" || second === "dlx") &&
    third
  ) {
    return `${first} ${second} ${third}`;
  }
  return text;
}

/**
 * Claude `Bash(...)` rules for the repo's own Tier 1 commands, so a worker can run the
 * checks directly for fast feedback. Quick commands are cut at `{changedFiles}`, and
 * `npx`/`pnpm exec`/`bunx` wrappers keep only the wrapped binary.
 */
export function deriveWorkerCommandTools(
  checks: ReadonlyArray<{ cmd: string; quick?: string }>
): string[] {
  const tools: string[] = [];
  for (const check of checks) {
    for (const command of [check.cmd, check.quick]) {
      const prefix = commandPrefix(command);
      if (!prefix) {
        continue;
      }
      const tool = `Bash(${prefix}:*)`;
      if (!tools.includes(tool)) {
        tools.push(tool);
      }
    }
  }
  return tools;
}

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
 * Isolation from the user's personal Claude Code settings (docs/MASTER_SPEC.md Section 3).
 *
 * Can isolate:
 * - `--setting-sources ""` skips the user, project, and local settings sources, so the user's
 *   `~/.claude/settings.json`, MCP servers, hooks, custom output style, and `~/.claude/CLAUDE.md`
 *   are not loaded.
 * - `--strict-mcp-config` makes only the servers in `--mcp-config` (the loopsync server) load.
 * - The per-worker `--settings` file sets `autoMemoryEnabled: false`, and `disableAllHooks: true`
 *   unless it carries loopsync's telemetry hooks; the harness env sets
 *   `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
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
    ...(isolate ? ["--setting-sources", "", "--strict-mcp-config"] : []),
    ...(options.settingsPath ? ["--settings", options.settingsPath] : []),
    "--permission-mode",
    options.permissionMode ?? "dontAsk",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-budget-usd",
    String(options.maxBudgetUsd ?? 15),
    ...(allowedTools.length ? ["--allowedTools", allowedTools.join(",")] : []),
    ...(options.model ? ["--model", options.model] : []),
  ];
}

/** Where the harness abstraction writes the temporary MCP config. */
export function claudeMcpConfigPath(mcpConfigDir: string): string {
  return join(mcpConfigDir, "loopsync-mcp.json");
}

/** Where the harness writes the per-worker isolation settings (merged with telemetry hooks). */
export function claudeWorkerSettingsPath(mcpConfigDir: string): string {
  return join(mcpConfigDir, "claude-worker-settings.json");
}

export function buildClaudeHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  const isolate = options.inheritUserSettings !== true;
  // Isolated workers get one per-worker settings file that also holds the telemetry hooks.
  const settingsPath = isolate
    ? claudeWorkerSettingsPath(options.mcpConfigDir)
    : options.telemetrySettingsPath;
  const env: Record<string, string> = {
    ...(isolate ? CLAUDE_ISOLATION_ENV : {}),
    ...(options.telemetryEnv ?? {}),
  };
  return {
    cmd: process.env.LOOPSYNC_CLAUDE_BIN || "claude",
    args: buildClaudeArgv({
      prompt: options.prompt,
      cwd: options.cwd,
      mcpConfigPath: claudeMcpConfigPath(options.mcpConfigDir),
      maxBudgetUsd: options.maxBudgetUsd,
      permissionMode: options.mode === "plan" ? "plan" : "dontAsk",
      inheritUserSettings: options.inheritUserSettings,
      ...(settingsPath ? { settingsPath } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.mode === "plan"
        ? {}
        : {
            allowedTools: CLAUDE_WORKER_ALLOWED_TOOLS,
            extraAllowedTools: options.extraAllowedTools,
          }),
    }),
    // Telemetry env carries the receiver token: env only, never argv.
    ...(Object.keys(env).length > 0 ? { env } : {}),
    envStrip: [...CLAUDE_ENV_STRIP],
    stdin: "ignore",
  };
}

export const claudeHarness: Harness = {
  name: "claude",
  capabilities: CLAUDE_CAPABILITIES,
  buildArgv: buildClaudeHarnessArgv,
  async launch(options) {
    await mkdir(options.mcpConfigDir, { recursive: true });
    if (options.inheritUserSettings !== true) {
      await writeClaudeWorkerSettings(
        claudeWorkerSettingsPath(options.mcpConfigDir),
        options.telemetrySettingsPath
      );
    }
    await writeClaudeMcpConfig({
      directory: options.mcpConfigDir,
      ...(options.extraMcpServers ? { extraServers: options.extraMcpServers } : {}),
    });
    return launchHarness(buildClaudeHarnessArgv(options), options);
  },
};
