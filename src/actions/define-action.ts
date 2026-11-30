import { z, ZodTypeAny } from "zod";
import { loadLoopsyncConfig } from "../adapters/detector.js";
import { createTelemetryContext, emitEvent, type TelemetryContext } from "../telemetry/index.js";
import { registerRepo } from "../telemetry/registry.js";

export interface ActionContext {
  repoRoot: string;
  /** Directory the command was invoked from (may be a linked worktree). */
  cwd?: string;
  runId?: string;
  signal?: AbortSignal;
}

export interface ActionDefinition<TInput extends ZodTypeAny, TOutput> {
  name: string;
  description: string;
  inputSchema: TInput;
  handler: (input: z.infer<TInput>, ctx: ActionContext) => Promise<TOutput>;
}

export function defineAction<TInput extends ZodTypeAny, TOutput>(
  def: ActionDefinition<TInput, TOutput>
): ActionDefinition<TInput, TOutput> {
  return def;
}

/** Where an action call came from. */
export type ActionSurface = "cli" | "mcp";

/**
 * Build a telemetry context for a run from the repo's `telemetry` config. A missing or invalid
 * config means the defaults (enabled). Never throws.
 */
export async function actionTelemetryContext(
  repoRoot: string,
  runId: string,
  extra: Partial<Pick<TelemetryContext, "taskId" | "attempt" | "wave" | "gitSha">> = {}
): Promise<TelemetryContext> {
  let enabled = true;
  try {
    const config = await loadLoopsyncConfig(repoRoot);
    enabled = config?.telemetry?.enabled ?? true;
  } catch {
    // Invalid config: the action itself reports it. Keep the default.
  }
  return createTelemetryContext({ repoRoot, runId, config: { enabled }, ...extra });
}

function inputRunId(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const runId = (input as { runId?: unknown }).runId;
  return typeof runId === "string" && runId.length > 0 ? runId : undefined;
}

/**
 * Run an action handler. When the input has a runId, append one `action.call` record to that
 * run's `events.jsonl`. CLI and MCP both call this, so both surfaces record the same fields.
 */
export async function invokeAction<TInput extends ZodTypeAny, TOutput>(
  action: ActionDefinition<TInput, TOutput>,
  input: z.infer<TInput>,
  ctx: ActionContext,
  surface: ActionSurface
): Promise<TOutput> {
  const runId = inputRunId(input) ?? ctx.runId;
  const started = Date.now();
  let ok = false;
  let errorName: string | undefined;
  try {
    const result = await action.handler(input, ctx);
    ok = true;
    return result;
  } catch (error) {
    errorName = error instanceof Error ? error.name : typeof error;
    throw error;
  } finally {
    if (runId) {
      try {
        const telemetry = await actionTelemetryContext(ctx.repoRoot, runId);
        await emitEvent(telemetry, "action.call", {
          action: action.name,
          surface,
          durationMs: Date.now() - started,
          ok,
          ...(errorName !== undefined ? { errorName } : {}),
        });
      } catch {
        // Telemetry never throws into the caller.
      }
    }
    try {
      await registerRepo(ctx.repoRoot);
    } catch {
      // The repo registry never throws into the caller.
    }
  }
}
