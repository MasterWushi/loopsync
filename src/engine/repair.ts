import { createHash } from "node:crypto";
import type { LoopsyncConfig } from "../adapters/detector.js";
import { evaluateFailureHash, redactSecrets } from "../guards/circuit-breaker.js";
import type { Task, TasksJson, VerificationReceipt } from "../state/store.js";
import { childTelemetryContext, emitEvent, type TelemetryContext } from "../telemetry/index.js";
import { failureEnvelopeSchema, type FailureEnvelope } from "./envelopes.js";
import type { FailureDecision, FailureRecord, WorkerEntry, WorkerOutcome } from "./types.js";

/**
 * Failure repair for wave attempts: parse failure envelopes, hash failures stably, decide
 * retry versus circuit abort, and track the saved worker refs a later attempt can reuse.
 */

/** Failure envelopes from the previous candidate verification; empty when absent or invalid. */
export function parseFailureEnvelopes(text: string): FailureEnvelope[] {
  if (!text.trim()) {
    return [];
  }
  try {
    const result = failureEnvelopeSchema.array().safeParse(JSON.parse(text));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

/** Stable failure hash: redact secrets and remove paths, timestamps and durations. */
export function hashText(text: string, cwd: string): string {
  const normalized = redactSecrets(text)
    .replaceAll(cwd, "<WORKTREE>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.\dZ]*\b/g, "<TS>")
    .replace(/\b\d+ms\b/g, "<MS>")
    .trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Hash only the parts of a receipt that should repeat across identical attempts. */
export function receiptFailureHash(receipt: VerificationReceipt): string {
  const parts: string[] = [];
  for (const check of receipt.tier1) {
    if (!check.passed) {
      parts.push(`tier1:${check.id}:${check.failureHash ?? String(check.exitCode)}`);
    }
  }
  if (receipt.drift.status === "conflicted") {
    parts.push(`drift:${receipt.drift.conflictedFiles.join(",")}`);
  }
  if (receipt.guard && !receipt.guard.ok) {
    parts.push(`guard:${receipt.guard.violations.join(";")}`);
  }
  const basis = parts.length > 0 ? parts.sort().join("\n") : "unknown";
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

/**
 * Set or clear each launched task's `savedRef`. A task keeps a ref when its worker passed
 * inspection (and integration) but the candidate was reset, or when a failed attempt left
 * dirty work that loopsync committed for reuse. Work rejected by another guard (for example
 * protected paths) is saved but never reused automatically.
 */
export function applySavedRefs(
  tasks: TasksJson,
  entries: WorkerEntry[],
  outcomeById: Map<string, WorkerOutcome>,
  candidateReset: boolean
): TasksJson {
  const byId = new Map(entries.map((entry) => [entry.task.id, entry]));
  return {
    ...tasks,
    tasks: tasks.tasks.map((task) => {
      const entry = byId.get(task.id);
      const outcome = outcomeById.get(task.id);
      if (!entry?.launched || !outcome) {
        // The worker never ran this wave: keep what the task had.
        return task;
      }
      const next: Task = { ...task };
      delete next.savedRef;
      if (
        candidateReset &&
        entry.savedRef &&
        task.status !== "completed" &&
        (outcome.ok || outcome.savedForRetry)
      ) {
        next.savedRef = entry.savedRef;
      }
      return next;
    }),
  };
}

export function applyFailures(
  tasksJson: TasksJson,
  records: FailureRecord[],
  config: LoopsyncConfig
): {
  tasks: TasksJson;
  aborted: boolean;
  abortReason?: string;
  decisions: FailureDecision[];
} {
  const byId = new Map(records.map((record) => [record.taskId, record]));
  let aborted = false;
  let abortReason: string | undefined;
  const decisions: FailureDecision[] = [];

  const tasks = tasksJson.tasks.map((task) => {
    const record = byId.get(task.id);
    if (!record) {
      return task;
    }
    const attempts = task.attempts + 1;
    const failureHashes = [...task.failureHashes, record.failureHash];
    const decision = evaluateFailureHash(
      task.failureHashes,
      record.failureHash,
      config.circuitBreakers.identicalFailureAbortCount
    );
    let status: Task["status"] = "failed";
    let kind: FailureDecision["decision"] = "retry";
    if (decision.abort) {
      status = "blocked";
      aborted = true;
      abortReason ??= `Task ${task.id}: ${decision.reason}`;
      kind = "identical_failure_hash";
    } else if (attempts >= config.circuitBreakers.maxWaveRetries) {
      status = "blocked";
      aborted = true;
      abortReason ??= `Task ${task.id} reached maxWaveRetries (${config.circuitBreakers.maxWaveRetries})`;
      kind = "max_retries";
    }
    decisions.push({ taskId: task.id, attempt: attempts, failureHash: record.failureHash, decision: kind });
    return { ...task, attempts, failureHashes, status };
  });

  return {
    tasks: { ...tasksJson, tasks },
    aborted,
    ...(abortReason ? { abortReason } : {}),
    decisions,
  };
}

/** Emit one `retry` or `circuit.abort` event per failed task. */
export async function emitFailureDecisions(
  telemetry: TelemetryContext,
  decisions: FailureDecision[],
  maxRetries: number
): Promise<void> {
  for (const item of decisions) {
    const child = childTelemetryContext(telemetry, { taskId: item.taskId, attempt: item.attempt });
    if (item.decision === "retry") {
      await emitEvent(child, "retry", {
        failureHash: item.failureHash,
        nextAttempt: item.attempt + 1,
        maxRetries,
      });
    } else {
      await emitEvent(child, "circuit.abort", {
        reason: item.decision,
        failureHash: item.failureHash,
        maxRetries,
      });
    }
  }
}
