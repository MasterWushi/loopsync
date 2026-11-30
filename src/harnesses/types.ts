/** Harness names supported by the orchestrator, in user-facing order. */
export const harnessNames = ["claude", "codex", "pi", "opencode"] as const;

export type HarnessName = (typeof harnessNames)[number];

export interface HarnessLaunchOptions {
  cwd: string;
  prompt: string;
  mode: "plan" | "work";
  maxTurns?: number;
  maxBudgetUsd?: number;
  timeoutSec: number;
  /** Where a harness may write its temporary MCP config. */
  mcpConfigDir: string;
  /** Full raw stdout/stderr spillover. */
  logPath: string;
  signal?: AbortSignal;
  /** Optional model id passed through to harnesses that accept `--model`. */
  model?: string;
  /**
   * When true, let the CLI load the user's personal settings, MCP servers, hooks, and plugins.
   * Default false: a headless worker sees loopsync's MCP server only.
   */
  inheritUserSettings?: boolean;
  /**
   * Extra tools selected by `harness.toolPruning`. Harnesses that have an allowlist
   * append them; harnesses without one ignore the field.
   */
  extraAllowedTools?: readonly string[];
  /**
   * MCP server definitions for `extraAllowedTools`, keyed by server name. Only the
   * Claude harness writes them into its temporary MCP config; others ignore the field.
   */
  extraMcpServers?: Record<string, Record<string, unknown>>;
}

export interface HarnessResult {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  logPath: string;
  excerpt: string;
}

export interface HarnessCommand {
  cmd: string;
  args: string[];
  /** Extra environment variables merged over the parent process env for this spawn. */
  env?: Record<string, string>;
}

export interface Harness {
  name: HarnessName;
  buildArgv(options: HarnessLaunchOptions): HarnessCommand;
  launch(options: HarnessLaunchOptions): Promise<HarnessResult>;
}
