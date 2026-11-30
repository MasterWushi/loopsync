/** Harness names supported by the orchestrator, in user-facing order. */
export const harnessNames = ["claude", "codex", "pi", "opencode"] as const;

export type HarnessName = (typeof harnessNames)[number];

export interface HarnessLaunchOptions {
  cwd: string;
  prompt: string;
  mode: "plan" | "work";
  /** Turn cap; only the Claude harness has a CLI flag for it. */
  maxTurns?: number;
  /** USD cap; only the Claude harness has a CLI flag for it. */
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
   * MCP server definitions for `extraAllowedTools`, keyed by server name. Claude writes them
   * into its temporary MCP config, Codex passes them as `-c` config overrides, and OpenCode
   * merges them into `OPENCODE_CONFIG_CONTENT`. Pi has no per-launch MCP flag, so it ignores
   * the field and its workers run the CLI `verify` instead. Only stdio servers convert; url
   * servers are skipped outside Claude.
   */
  extraMcpServers?: Record<string, Record<string, unknown>>;
  /**
   * Claude only: telemetry env vars (OTLP endpoint, token, resource attributes) merged into the
   * spawn env. Never put in argv. Other harnesses ignore the field.
   */
  telemetryEnv?: Record<string, string>;
  /** Claude only: hooks settings file passed as `--settings <path>`. Other harnesses ignore it. */
  telemetrySettingsPath?: string;
}

export interface HarnessResult {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  logPath: string;
  excerpt: string;
  /** Secrets replaced in the spilled log; absent when the launcher does not count them. */
  redactions?: number;
  /** Worker stdout alone (no stderr), redacted. The combined log at `logPath` is unchanged. */
  stdout?: string;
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
