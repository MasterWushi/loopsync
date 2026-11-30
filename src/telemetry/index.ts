import type { TelemetryConfig } from "../adapters/detector.js";
import { appendTelemetry, type TelemetryContext, type TelemetryFields } from "./writer.js";

export * from "./paths.js";
export * from "./writer.js";

/** Record kinds in `events.jsonl`. */
export type TelemetryEventKind =
  | "action.call"
  | "wave.start"
  | "wave.end"
  | "attempt.start"
  | "attempt.end"
  | "verify.check"
  | "guard.trip"
  | "redaction"
  | "retry"
  | "circuit.abort"
  | "judge.verdict"
  | "receipt.written"
  | "pr.open"
  | "land"
  | "clean"
  | "ci.result"
  | "telemetry.degraded"
  | "transcript.missing";

/** Label kinds in `outcomes.jsonl`. */
export type TelemetryOutcomeKind = "review" | "land" | "ci" | "judge_label" | "reverted";

export interface TelemetryContextInput {
  readonly repoRoot: string;
  readonly runId: string;
  /** Parsed `telemetry` config section; absent means the defaults (enabled). */
  readonly config?: Pick<TelemetryConfig, "enabled"> | null;
  readonly taskId?: string;
  readonly attempt?: number;
  readonly wave?: number;
  readonly gitSha?: string;
}

/** Build a context from the run and the loaded `telemetry` config. */
export function createTelemetryContext(input: TelemetryContextInput): TelemetryContext {
  const { config, ...rest } = input;
  return { ...rest, enabled: config?.enabled ?? true };
}

/** Append a loopsync action record to `events.jsonl`. Never throws. */
export function emitEvent(
  ctx: TelemetryContext,
  kind: TelemetryEventKind,
  fields: TelemetryFields = {}
): Promise<void> {
  return appendTelemetry(ctx, "events", kind, fields);
}

/** Append a label record to `outcomes.jsonl`. Never throws. */
export function emitOutcome(
  ctx: TelemetryContext,
  kind: TelemetryOutcomeKind,
  fields: TelemetryFields = {}
): Promise<void> {
  return appendTelemetry(ctx, "outcomes", kind, fields);
}

/** Record a redaction done outside telemetry (logs, receipts). Writes nothing when count is 0. */
export async function emitRedaction(
  ctx: TelemetryContext,
  where: string,
  count: number
): Promise<void> {
  if (count > 0) await emitEvent(ctx, "redaction", { where, count });
}
