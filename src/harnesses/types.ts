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
}

export interface Harness {
  name: HarnessName;
  buildArgv(options: HarnessLaunchOptions): HarnessCommand;
  launch(options: HarnessLaunchOptions): Promise<HarnessResult>;
}
