import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { telemetryStreamPath, type TelemetryStream } from "./paths.js";

export const TELEMETRY_SCHEMA_VERSION = 1;

/** Where and for which run telemetry is written. Child contexts add task, attempt, and wave. */
export interface TelemetryContext {
  readonly repoRoot: string;
  readonly runId: string;
  /** False turns every write into a no-op. Defaults to true. */
  readonly enabled?: boolean;
  readonly taskId?: string;
  /** 1-based. */
  readonly attempt?: number;
  readonly wave?: number;
  readonly gitSha?: string;
}

export type TelemetryFields = Record<string, unknown>;

/** Common fields present on every record. */
export interface TelemetryRecord extends TelemetryFields {
  schema: typeof TELEMETRY_SCHEMA_VERSION;
  ts: string;
  runId: string;
  kind: string;
  taskId?: string;
  attempt?: number;
  wave?: number;
  gitSha?: string;
}

const pending = new Map<string, Promise<void>>();

/** Return a context that adds or overrides task, attempt, wave, or SHA. */
export function childTelemetryContext(
  ctx: TelemetryContext,
  extra: Partial<Omit<TelemetryContext, "repoRoot" | "runId">>
): TelemetryContext {
  return { ...ctx, ...extra };
}

function redactValue(value: unknown, counter: { count: number }, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    const result = redactSecretsCounted(value);
    counter.count += result.count;
    return result.text;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value.map((item) => redactValue(item, counter, seen));
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (value instanceof Error) {
      return redactValue({ name: value.name, message: value.message }, counter, seen);
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactValue(item, counter, seen);
    }
    return out;
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Build one record with common fields first and every string redacted. */
export function buildTelemetryRecord(
  ctx: TelemetryContext,
  kind: string,
  fields: TelemetryFields = {}
): { record: TelemetryRecord; redactions: number } {
  const counter = { count: 0 };
  const common: Record<string, unknown> = {
    schema: TELEMETRY_SCHEMA_VERSION,
    ts: new Date().toISOString(),
    runId: ctx.runId,
    kind,
  };
  if (ctx.taskId !== undefined) common.taskId = ctx.taskId;
  if (ctx.attempt !== undefined) common.attempt = ctx.attempt;
  if (ctx.wave !== undefined) common.wave = ctx.wave;
  if (ctx.gitSha !== undefined) common.gitSha = ctx.gitSha;
  const merged: Record<string, unknown> = { ...common, ...fields };
  // Fields may set taskId, attempt, wave, or gitSha, but never the identity fields.
  merged.schema = TELEMETRY_SCHEMA_VERSION;
  merged.ts = common.ts;
  merged.runId = ctx.runId;
  merged.kind = kind;
  const record = redactValue(merged, counter, new WeakSet()) as TelemetryRecord;
  return { record, redactions: counter.count };
}

/** Queue one line per file so parallel appends never interleave. */
function enqueue(path: string, line: string): Promise<void> {
  const previous = pending.get(path) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, "utf8");
    })
    .catch(() => {
      // Telemetry never throws into the caller.
    });
  pending.set(path, next);
  void next.then(() => {
    if (pending.get(path) === next) pending.delete(path);
  });
  return next;
}

/**
 * Append one JSON line to `.loopsync/telemetry/<runId>/<stream>.jsonl`. Never throws. When
 * redaction replaced secrets, it also appends a `redaction` event to `events.jsonl`.
 */
export async function appendTelemetry(
  ctx: TelemetryContext,
  stream: TelemetryStream,
  kind: string,
  fields: TelemetryFields = {}
): Promise<void> {
  if (ctx.enabled === false) return;
  try {
    const path = telemetryStreamPath(ctx.repoRoot, ctx.runId, stream);
    const { record, redactions } = buildTelemetryRecord(ctx, kind, fields);
    const writes = [enqueue(path, `${JSON.stringify(record)}\n`)];
    if (redactions > 0 && kind !== "redaction") {
      const event = buildTelemetryRecord(ctx, "redaction", {
        where: `telemetry.${stream}.${kind}`,
        count: redactions,
      }).record;
      writes.push(
        enqueue(telemetryStreamPath(ctx.repoRoot, ctx.runId, "events"), `${JSON.stringify(event)}\n`)
      );
    }
    await Promise.all(writes);
  } catch {
    // Bad runId, unserializable value, or I/O error: drop the record.
  }
}

/** Resolve when every queued telemetry write has finished. */
export async function flushTelemetry(): Promise<void> {
  while (pending.size > 0) {
    await Promise.all([...pending.values()]);
  }
}
