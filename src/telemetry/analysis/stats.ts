import { readdir, stat } from "node:fs/promises";
import { telemetryRoot } from "../paths.js";
import { buildRunReport, topCounts, type CountEntry, type RunReport } from "./report.js";
import {
  checkRevertsDetailed,
  type RevertCheckResult,
  type RevertedOutcome,
} from "./revert.js";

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

/** Validate `since` and `limit`; returns `since` in ms, or null. */
function parseStatsOptions(options: { since?: string; limit?: number }): number | null {
  let sinceMs: number | null = null;
  if (options.since !== undefined) {
    sinceMs = Date.parse(options.since);
    if (Number.isNaN(sinceMs)) throw new Error(`since must be an ISO date (got ${options.since})`);
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new Error(`limit must be a positive integer (got ${options.limit})`);
  }
  return sinceMs;
}

async function collectReports(repoRoot: string): Promise<RunReport[]> {
  const reports: RunReport[] = [];
  for (const runId of await listRunIds(repoRoot)) {
    try {
      reports.push(await buildRunReport(repoRoot, runId));
    } catch {
      // Unsafe directory name: skip.
    }
  }
  return reports;
}

interface RepoRun {
  root: string;
  report: RunReport;
}

/** Apply `since`, sort most recent first (runs without records last), then apply `limit`. */
function selectRuns(runs: RepoRun[], sinceMs: number | null, limit: number | undefined): RepoRun[] {
  let selected = runs;
  if (sinceMs !== null) {
    selected = selected.filter(
      ({ report }) => report.lastTs !== null && Date.parse(report.lastTs) >= sinceMs
    );
  }
  selected = [...selected].sort((x, y) => {
    const a = x.report;
    const b = y.report;
    if (a.lastTs === b.lastTs) {
      if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
      return x.root < y.root ? -1 : x.root > y.root ? 1 : 0;
    }
    if (a.lastTs === null) return 1;
    if (b.lastTs === null) return -1;
    return a.lastTs > b.lastTs ? -1 : 1;
  });
  if (limit !== undefined) selected = selected.slice(0, limit);
  return selected;
}

/**
 * Aggregate runs. A run counts as reverted when it has a `reverted` outcome or when
 * `foundReverted` (the revert check found one this call) returns true.
 */
function aggregate(
  runs: RepoRun[],
  foundReverted: (run: RepoRun) => boolean,
  newlyReverted: RevertedOutcome[]
): TelemetryStats {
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
  for (const run of runs) {
    const { report } = run;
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
    if (report.revertedShas.length > 0 || foundReverted(run)) reverted += 1;
  }

  totalCostUsd = roundUsd(totalCostUsd);
  return {
    runs: runs.length,
    runIds: runs.map((r) => r.report.runId),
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

async function revertCheckFor(
  repoRoot: string,
  runIds: string[],
  checkReverts: boolean | undefined,
  enabled: boolean | undefined
): Promise<RevertCheckResult> {
  return checkReverts === false
    ? { found: [], written: [] }
    : checkRevertsDetailed(repoRoot, runIds, { enabled: enabled ?? true });
}

/**
 * Aggregate every run under `.loopsync/telemetry/`. Never throws on bad data; throws only for an
 * invalid `since` or `limit`.
 */
export async function buildStats(
  repoRoot: string,
  options: StatsOptions = {}
): Promise<TelemetryStats> {
  const sinceMs = parseStatsOptions(options);
  const runs = selectRuns(
    (await collectReports(repoRoot)).map((report) => ({ root: repoRoot, report })),
    sinceMs,
    options.limit
  );
  const revertCheck = await revertCheckFor(
    repoRoot,
    runs.map((r) => r.report.runId),
    options.checkReverts,
    options.enabled
  );
  return aggregate(
    runs,
    (run) => revertCheck.found.some((r) => r.runId === run.report.runId),
    revertCheck.written
  );
}

/** One registered repo for {@link buildCrossRepoStats}. */
export interface CrossRepoTarget {
  root: string;
  /** The repo's `telemetry.enabled`; with `false` its revert check appends nothing. */
  enabled?: boolean;
}

export interface CrossRepoStatsOptions {
  /** ISO date; applies to the merged run list of all repos. */
  since?: string;
  /** Keep only the most recent `limit` runs over all repos. */
  limit?: number;
  /** Run the revert check in each repo. Default `true`. */
  checkReverts?: boolean;
}

/** Per-repo totals in cross-repo stats. */
export interface RepoStatsEntry {
  root: string;
  runs: number;
  passAt1: number | null;
  costUsd: number;
  landed: number;
  reverted: number;
}

export interface CrossRepoRevertedOutcome extends RevertedOutcome {
  repoRoot: string;
}

export interface CrossRepoTelemetryStats extends TelemetryStats {
  newlyReverted: CrossRepoRevertedOutcome[];
  /** Per-repo totals for every target that exists, in target order. */
  repos: RepoStatsEntry[];
  /** Target roots whose directory or `.loopsync/telemetry/` does not exist. */
  missingRepos: string[];
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Aggregate runs over several repos. `since` and `limit` apply to the merged run list; runs are
 * keyed by (repo root, runId), so one runId in two repos counts twice. Each repo's revert check
 * runs git in that repo's root and writes `reverted` outcomes into that repo's telemetry. A repo
 * whose root or `.loopsync/telemetry/` is missing goes to `missingRepos`. Throws only for an
 * invalid `since` or `limit`.
 */
export async function buildCrossRepoStats(
  targets: readonly CrossRepoTarget[],
  options: CrossRepoStatsOptions = {}
): Promise<CrossRepoTelemetryStats> {
  const sinceMs = parseStatsOptions(options);
  const missingRepos: string[] = [];
  const present: CrossRepoTarget[] = [];
  const all: RepoRun[] = [];
  for (const target of targets) {
    if (!(await isDirectory(target.root)) || !(await isDirectory(telemetryRoot(target.root)))) {
      missingRepos.push(target.root);
      continue;
    }
    present.push(target);
    for (const report of await collectReports(target.root)) all.push({ root: target.root, report });
  }
  const runs = selectRuns(all, sinceMs, options.limit);

  const found = new Set<string>();
  const key = (run: RepoRun) => JSON.stringify([run.root, run.report.runId]);
  const newlyReverted: CrossRepoRevertedOutcome[] = [];
  const repos: RepoStatsEntry[] = [];
  for (const target of present) {
    const repoRuns = runs.filter((r) => r.root === target.root);
    const check = await revertCheckFor(
      target.root,
      repoRuns.map((r) => r.report.runId),
      options.checkReverts,
      target.enabled
    );
    for (const outcome of check.found) found.add(JSON.stringify([target.root, outcome.runId]));
    for (const outcome of check.written) newlyReverted.push({ ...outcome, repoRoot: target.root });
    const repoStats = aggregate(repoRuns, (run) => found.has(key(run)), []);
    repos.push({
      root: target.root,
      runs: repoStats.runs,
      passAt1: repoStats.passAt1,
      costUsd: repoStats.totalCostUsd,
      landed: repoStats.landed,
      reverted: repoStats.reverted,
    });
  }

  const totals = aggregate(runs, (run) => found.has(key(run)), []);
  return { ...totals, newlyReverted, repos, missingRepos };
}
