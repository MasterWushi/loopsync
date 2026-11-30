import { join } from "node:path";
import {
  telemetryDirectory,
  telemetrySnapshotDirectory,
  telemetryStreamPath,
  type TelemetryStream,
} from "../paths.js";
import { num, readJsonFile, readTelemetryJsonl, str, type ReadRecord } from "./reader.js";

export const TELEMETRY_STREAMS: readonly TelemetryStream[] = [
  "events",
  "outcomes",
  "attempts",
  "otel",
  "hooks",
];

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

export interface RunReportTotals {
  /** Sum of `attempt.metrics.totalCostUsd`. */
  costUsd: number;
  /** Sum of `wave.end.durationMs`. */
  wallMs: number;
  /** Sum of `attempt.end.durationMs`; when no `attempt.end` exists, sum of `attempt.metrics.durationMs`. */
  agentMs: number;
  /** Sum of `verify.check.durationMs`. */
  verifyMs: number;
  tokens: TokenTotals;
  /** `cacheRead / (input + cacheRead + cacheCreation)`, `null` when the sum is 0. */
  cacheHitRate: number | null;
}

export type TaskOutcome = "passed" | "failed" | "launch_failed" | "blocked" | "skipped" | "pending" | "unknown";

export interface RunReportTask {
  taskId: string;
  attempts: number;
  outcome: TaskOutcome;
  /** True when the task passed and needed exactly one attempt. */
  passedFirstAttempt: boolean;
  costUsd: number;
  turns: number;
  failureHashes: string[];
}

export interface CountEntry {
  key: string;
  count: number;
}

export interface RunReport {
  runId: string;
  /** Earliest and latest `ts` in all streams (`null` when there are no records). */
  firstTs: string | null;
  lastTs: string | null;
  totals: RunReportTotals;
  tasks: RunReportTask[];
  retries: { total: number; byTask: Record<string, number> };
  /** `PreToolUse` hooks by tool; without hook records, OTel `tool_result` logs by tool. */
  toolCalls: Record<string, number>;
  /** `attempt.metrics.permissionDenials` summed by tool. */
  toolDenials: Record<string, number>;
  /** `guard.trip` events by `guard`. */
  guardTrips: Record<string, number>;
  /** `attempt.end.failureHash` counts, most frequent first. */
  topFailureHashes: CountEntry[];
  /** Every `attempt.end.failureHash` with its count. */
  failureHashCounts: Record<string, number>;
  /** OTel `api_error` logs; `byStatus` keys are `status_code` (else `error`, else `unknown`). */
  apiErrors: { total: number; byStatus: Record<string, number> };
  /** `landedSha` of each `land` outcome. */
  landedShas: string[];
  /** `landedSha` of each `reverted` outcome. */
  revertedShas: string[];
  /** Streams whose file is absent. */
  missing: TelemetryStream[];
  /** Malformed lines and records with `schema` > 1, over all streams. */
  skipped: number;
}

function inc(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Sort a count map by count (desc), then key (asc), and keep the first `limit` entries. */
export function topCounts(map: Record<string, number>, limit: number): CountEntry[] {
  return Object.entries(map)
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, limit);
}

interface SnapshotTask {
  id: string;
  status: string | null;
  attempts: number;
  failureHashes: string[];
}

async function readSnapshotTasks(repoRoot: string, runId: string): Promise<SnapshotTask[]> {
  const data = await readJsonFile(join(telemetrySnapshotDirectory(repoRoot, runId), "tasks.json"));
  if (typeof data !== "object" || data === null) return [];
  const tasks = (data as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return [];
  const result: SnapshotTask[] = [];
  for (const task of tasks) {
    if (typeof task !== "object" || task === null) continue;
    const t = task as Record<string, unknown>;
    const id = str(t.id);
    if (!id) continue;
    result.push({
      id,
      status: str(t.status),
      attempts: num(t.attempts),
      failureHashes: Array.isArray(t.failureHashes)
        ? t.failureHashes.filter((h): h is string => typeof h === "string" && h !== "")
        : [],
    });
  }
  return result;
}

function snapshotOutcome(status: string | null): TaskOutcome | null {
  switch (status) {
    case "completed":
      return "passed";
    case "failed":
    case "blocked":
    case "skipped":
    case "pending":
      return status;
    case "in_progress":
      return "pending";
    default:
      return null;
  }
}

function attemptOutcome(value: unknown): TaskOutcome {
  return value === "passed" || value === "failed" || value === "launch_failed" ? value : "unknown";
}

/**
 * Build the report for one run from `.loopsync/telemetry/<runId>/`. Never throws on bad data;
 * throws only for an unsafe `runId`.
 */
export async function buildRunReport(repoRoot: string, runId: string): Promise<RunReport> {
  telemetryDirectory(repoRoot, runId); // validates runId
  const streams = {} as Record<TelemetryStream, ReadRecord[]>;
  const missing: TelemetryStream[] = [];
  let skipped = 0;
  await Promise.all(
    TELEMETRY_STREAMS.map(async (stream) => {
      const read = await readTelemetryJsonl(telemetryStreamPath(repoRoot, runId, stream));
      streams[stream] = read.records;
      skipped += read.skipped;
      if (read.missing) missing.push(stream);
    })
  );
  missing.sort((a, b) => TELEMETRY_STREAMS.indexOf(a) - TELEMETRY_STREAMS.indexOf(b));

  let firstTs: string | null = null;
  let lastTs: string | null = null;
  for (const stream of TELEMETRY_STREAMS) {
    for (const record of streams[stream]) {
      if (Number.isNaN(Date.parse(record.ts))) continue;
      if (firstTs === null || record.ts < firstTs) firstTs = record.ts;
      if (lastTs === null || record.ts > lastTs) lastTs = record.ts;
    }
  }

  const tokens: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let costUsd = 0;
  let wallMs = 0;
  let verifyMs = 0;
  let attemptEndMs = 0;
  let metricsMs = 0;
  let sawAttemptEnd = false;

  // Per-task accumulators, in first-seen order.
  const taskOrder: string[] = [];
  const perTask = new Map<
    string,
    {
      maxAttempt: number;
      endCount: number;
      lastEnd: { attempt: number; outcome: TaskOutcome } | null;
      costUsd: number;
      turns: number;
      failureHashes: string[];
    }
  >();
  const task = (taskId: string) => {
    let entry = perTask.get(taskId);
    if (!entry) {
      entry = { maxAttempt: 0, endCount: 0, lastEnd: null, costUsd: 0, turns: 0, failureHashes: [] };
      perTask.set(taskId, entry);
      taskOrder.push(taskId);
    }
    return entry;
  };
  const addHash = (list: string[], hash: string | null) => {
    if (hash && !list.includes(hash)) list.push(hash);
  };

  const snapshotTasks = await readSnapshotTasks(repoRoot, runId);
  for (const t of snapshotTasks) task(t.id);

  const retriesByTask: Record<string, number> = {};
  let retriesTotal = 0;
  const guardTrips: Record<string, number> = {};
  const failureCounts: Record<string, number> = {};

  for (const r of streams.events) {
    const taskId = str(r.taskId);
    switch (r.kind) {
      case "wave.end":
        wallMs += num(r.durationMs);
        break;
      case "verify.check":
        verifyMs += num(r.durationMs);
        break;
      case "attempt.start":
        if (taskId) {
          const t = task(taskId);
          t.maxAttempt = Math.max(t.maxAttempt, num(r.attempt));
        }
        break;
      case "attempt.end": {
        sawAttemptEnd = true;
        attemptEndMs += num(r.durationMs);
        const hash = str(r.failureHash);
        if (hash) inc(failureCounts, hash);
        if (taskId) {
          const t = task(taskId);
          const attempt = num(r.attempt);
          t.maxAttempt = Math.max(t.maxAttempt, attempt);
          t.endCount += 1;
          if (!t.lastEnd || attempt >= t.lastEnd.attempt) {
            t.lastEnd = { attempt, outcome: attemptOutcome(r.outcome) };
          }
          addHash(t.failureHashes, hash);
        }
        break;
      }
      case "retry":
        retriesTotal += 1;
        if (taskId) inc(retriesByTask, taskId);
        break;
      case "guard.trip":
        inc(guardTrips, str(r.guard) ?? "unknown");
        break;
      default:
        break;
    }
  }

  const toolDenials: Record<string, number> = {};
  for (const r of streams.attempts) {
    if (r.kind !== "attempt.metrics") continue;
    const cost = num(r.totalCostUsd);
    costUsd += cost;
    metricsMs += num(r.durationMs);
    const usage = (typeof r.usage === "object" && r.usage !== null ? r.usage : {}) as Record<
      string,
      unknown
    >;
    tokens.input += num(usage.inputTokens);
    tokens.output += num(usage.outputTokens);
    tokens.cacheRead += num(usage.cacheReadTokens);
    tokens.cacheCreation += num(usage.cacheCreationTokens);
    if (Array.isArray(r.permissionDenials)) {
      for (const d of r.permissionDenials) {
        if (typeof d !== "object" || d === null) continue;
        const denial = d as Record<string, unknown>;
        inc(toolDenials, str(denial.toolName) ?? "unknown", num(denial.count) || 1);
      }
    }
    const taskId = str(r.taskId);
    if (taskId) {
      const t = task(taskId);
      t.costUsd += cost;
      t.turns += num(r.numTurns);
      t.maxAttempt = Math.max(t.maxAttempt, num(r.attempt));
    }
  }

  const toolCalls: Record<string, number> = {};
  const hookRecords = streams.hooks.filter((r) => r.kind === "hook");
  if (hookRecords.length > 0) {
    for (const r of hookRecords) {
      if (r.event === "PreToolUse") inc(toolCalls, str(r.toolName) ?? "unknown");
    }
  } else {
    for (const r of streams.otel) {
      if (r.kind === "otel.log" && r.name === "tool_result") {
        inc(toolCalls, str(attributes(r).tool_name) ?? "unknown");
      }
    }
  }

  const apiErrors = { total: 0, byStatus: {} as Record<string, number> };
  for (const r of streams.otel) {
    if (r.kind !== "otel.log" || r.name !== "api_error") continue;
    const attrs = attributes(r);
    const status = attrs.status_code ?? attrs.error;
    apiErrors.total += 1;
    inc(
      apiErrors.byStatus,
      typeof status === "number" ? String(status) : (str(status) ?? "unknown")
    );
  }

  const landedShas: string[] = [];
  const revertedShas: string[] = [];
  for (const r of streams.outcomes) {
    const sha = str(r.landedSha);
    if (r.kind === "land" && sha) addHash(landedShas, sha);
    if (r.kind === "reverted" && sha) addHash(revertedShas, sha);
  }

  const snapshotById = new Map(snapshotTasks.map((t) => [t.id, t]));
  const tasks: RunReportTask[] = taskOrder.map((taskId) => {
    const t = perTask.get(taskId)!;
    const snap = snapshotById.get(taskId);
    const attempts = Math.max(t.maxAttempt, t.endCount, snap?.attempts ?? 0);
    const failureHashes = [...t.failureHashes];
    for (const hash of snap?.failureHashes ?? []) addHash(failureHashes, hash);
    const outcome =
      snapshotOutcome(snap?.status ?? null) ?? t.lastEnd?.outcome ?? "unknown";
    return {
      taskId,
      attempts,
      outcome,
      passedFirstAttempt: outcome === "passed" && attempts === 1,
      costUsd: roundUsd(t.costUsd),
      turns: t.turns,
      failureHashes,
    };
  });

  const cacheDenominator = tokens.input + tokens.cacheRead + tokens.cacheCreation;
  return {
    runId,
    firstTs,
    lastTs,
    totals: {
      costUsd: roundUsd(costUsd),
      wallMs,
      agentMs: sawAttemptEnd ? attemptEndMs : metricsMs,
      verifyMs,
      tokens,
      cacheHitRate: cacheDenominator > 0 ? tokens.cacheRead / cacheDenominator : null,
    },
    tasks,
    retries: { total: retriesTotal, byTask: retriesByTask },
    toolCalls,
    toolDenials,
    guardTrips,
    topFailureHashes: topCounts(failureCounts, 10),
    failureHashCounts: failureCounts,
    apiErrors,
    landedShas,
    revertedShas,
    missing,
    skipped,
  };
}

function attributes(record: ReadRecord): Record<string, unknown> {
  const attrs = record.attributes;
  return typeof attrs === "object" && attrs !== null && !Array.isArray(attrs)
    ? (attrs as Record<string, unknown>)
    : {};
}
