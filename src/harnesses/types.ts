/** Harness names supported by the orchestrator, in user-facing order. */
export const harnessNames = ["claude", "codex", "pi", "opencode"] as const;

export type HarnessName = (typeof harnessNames)[number];

/** How a harness authenticates. loopsync only uses subscription/OAuth lanes. */
export type AuthLane = "oauth_cli" | "uds_proxy_key";

/** OS-level containment a harness can run under. */
export type SandboxMode = "none" | "native_readonly" | "srt" | "srt_readonly";

/** What a harness CLI supports (docs/MASTER_SPEC.md Section 4). */
export interface HarnessCapabilities {
  supportsReasoningEffort: boolean;
  /** Reasoning effort values the CLI accepts; empty when it has no such setting. */
  allowedReasoningEfforts: string[];
  supportsNativeReadOnlySandbox: boolean;
  supportsJsonSchema: boolean;
  authLane: AuthLane;
}

export interface HarnessLaunchOptions {
  cwd: string;
  prompt: string;
  mode: "plan" | "work";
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
  /** Optional provider name; harnesses that support it pair it with `model`. */
  provider?: string;
  /**
   * Optional reasoning effort. Each harness renders it with its own flag: Claude `--effort`,
   * Codex `-c model_reasoning_effort=...`, Pi `--thinking`. Harnesses without one ignore it.
   */
  reasoningEffort?: string;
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
  /**
   * Environment variable names removed from the spawn env after the merge (OAuth-only:
   * API keys never reach a worker). All other parent variables pass through.
   */
  envStrip?: string[];
  /** Child stdin. Always "ignore", so a CLI never waits on an open pipe. */
  stdin?: "ignore";
}

export interface Harness {
  name: HarnessName;
  capabilities: HarnessCapabilities;
  buildArgv(options: HarnessLaunchOptions): HarnessCommand;
  launch(options: HarnessLaunchOptions): Promise<HarnessResult>;
}
