import { readdir } from "node:fs/promises";
import { telemetryRoot } from "../paths.js";
import { buildRunReport, topCounts, type CountEntry, type RunReport } from "./report.js";
import { checkRevertsDetailed, type RevertedOutcome } from "./revert.js";

const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/;

export interface StatsOptions {
  /** ISO date; only runs with a record at or after this time count. */
  since?: string;
  /** Keep only the most recent `limit` runs (by latest record time). */
  limit?: number;
  /** Run the revert check and append `reverted` outcomes. Default `true`. */
  checkReverts?: boolean;
  /** `telemetry.enabled`; with `false` the revert check appends nothing. Default `true`. */
  enabled?: boolean;
}

export interface TelemetryStats {
  runs: number;
  runIds: string[];
  tasks: number;
  /** Tasks that passed on attempt 1 / all tasks; `null` without tasks. */
  passAt1: number | null;
  /** Number of retries (attempts - 1) -> number of tasks. */
  retryDistribution: Record<string, number>;
  totalCostUsd: number;
  /** Total cost / passed tasks; `null` without passed tasks. */
  costPerPassedTaskUsd: number | null;
  passedTasks: number;
  topFailureHashes: CountEntry[];
  toolDenials: Record<string, number>;
  /** Runs with at least one `land` outcome. */
  landed: number;
  /** Runs with at least one `reverted` outcome (after the revert check). */
  reverted: number;
  /** `reverted` outcomes appended by this call; empty when telemetry is disabled. */
  newlyReverted: RevertedOutcome[];
  /** Malformed lines and records with `schema` > 1, over all runs. */
  skipped: number;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

async function listRunIds(repoRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(telemetryRoot(repoRoot), { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && SAFE_RUN_ID.test(e.name) && e.name !== "." && e.name !== "..")
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Aggregate every run under `.loopsync/telemetry/`. Never throws on bad data; throws only for an
 * invalid `since` or `limit`.
 */
export async function buildStats(
  repoRoot: string,
  options: StatsOptions = {}
): Promise<TelemetryStats> {
  let sinceMs: number | null = null;
  if (options.since !== undefined) {
    sinceMs = Date.parse(options.since);
    if (Number.isNaN(sinceMs)) throw new Error(`since must be an ISO date (got ${options.since})`);
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new Error(`limit must be a positive integer (got ${options.limit})`);
  }

  let reports: RunReport[] = [];
  for (const runId of await listRunIds(repoRoot)) {
    try {
      reports.push(await buildRunReport(repoRoot, runId));
    } catch {
      // Unsafe directory name: skip.
    }
  }
  if (sinceMs !== null) {
    reports = reports.filter((r) => r.lastTs !== null && Date.parse(r.lastTs) >= sinceMs!);
  }
  // Most recent first; runs without records last.
  reports.sort((a, b) => {
    if (a.lastTs === b.lastTs) return a.runId < b.runId ? -1 : 1;
    if (a.lastTs === null) return 1;
    if (b.lastTs === null) return -1;
    return a.lastTs > b.lastTs ? -1 : 1;
  });
  if (options.limit !== undefined) reports = reports.slice(0, options.limit);

  const revertCheck =
    options.checkReverts === false
      ? { found: [], written: [] }
      : await checkRevertsDetailed(
          repoRoot,
          reports.map((r) => r.runId),
          { enabled: options.enabled ?? true }
        );
  const newlyReverted = revertCheck.written;

  let tasks = 0;
  let passedFirst = 0;
  let passedTasks = 0;
  let totalCostUsd = 0;
  let landed = 0;
  let reverted = 0;
  let skipped = 0;
  const retryDistribution: Record<string, number> = {};
  const failureCounts: Record<string, number> = {};
  const toolDenials: Record<string, number> = {};
  for (const report of reports) {
    skipped += report.skipped;
    totalCostUsd += report.totals.costUsd;
    for (const task of report.tasks) {
      tasks += 1;
      if (task.passedFirstAttempt) passedFirst += 1;
      if (task.outcome === "passed") passedTasks += 1;
      const retries = String(Math.max(0, task.attempts - 1));
      retryDistribution[retries] = (retryDistribution[retries] ?? 0) + 1;
    }
    for (const [hash, count] of Object.entries(report.failureHashCounts)) {
      failureCounts[hash] = (failureCounts[hash] ?? 0) + count;
    }
    for (const [tool, count] of Object.entries(report.toolDenials)) {
      toolDenials[tool] = (toolDenials[tool] ?? 0) + count;
    }
    if (report.landedShas.length > 0) landed += 1;
    if (
      report.revertedShas.length > 0 ||
      revertCheck.found.some((r) => r.runId === report.runId)
    ) {
      reverted += 1;
    }
  }

  totalCostUsd = roundUsd(totalCostUsd);
  return {
    runs: reports.length,
    runIds: reports.map((r) => r.runId),
    tasks,
    passAt1: tasks > 0 ? passedFirst / tasks : null,
    retryDistribution,
    totalCostUsd,
    costPerPassedTaskUsd: passedTasks > 0 ? roundUsd(totalCostUsd / passedTasks) : null,
    passedTasks,
    topFailureHashes: topCounts(failureCounts, 10),
    toolDenials,
    landed,
    reverted,
    newlyReverted,
    skipped,
  };
}
