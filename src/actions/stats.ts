import { z } from "zod";
import { defineAction } from "./define-action.js";
import { loadLoopsyncConfig } from "../adapters/detector.js";
import { buildStats, type TelemetryStats } from "../telemetry/analysis/index.js";

export const statsInputSchema = z
  .object({
    /** ISO date; only runs with a record at or after this time count. */
    since: z
      .string()
      .min(1)
      .refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be an ISO date" })
      .optional(),
    /** Keep only the most recent `limit` runs. */
    limit: z.coerce.number().int().positive().optional(),
  })
  .strict();

export interface StatsResult extends TelemetryStats {
  /** Short text summary; the CLI prints it without `--json`. */
  markdown: string;
}

function usd(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(4)}`;
}

export function renderStats(stats: TelemetryStats): string {
  const retries = Object.entries(stats.retryDistribution)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([retriesCount, tasks]) => `${retriesCount}:${tasks}`)
    .join(", ");
  const denials = Object.entries(stats.toolDenials)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tool, count]) => `${tool}=${count}`)
    .join(", ");
  const lines = [
    "# Telemetry stats",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Runs | ${stats.runs} |`,
    `| Tasks | ${stats.tasks} |`,
    `| pass@1 | ${stats.passAt1 === null ? "n/a" : `${(stats.passAt1 * 100).toFixed(1)}%`} |`,
    `| Passed tasks | ${stats.passedTasks} |`,
    `| Total cost | ${usd(stats.totalCostUsd)} |`,
    `| Cost per passed task | ${usd(stats.costPerPassedTaskUsd)} |`,
    `| Landed | ${stats.landed} |`,
    `| Reverted | ${stats.reverted} |`,
    `| Skipped lines | ${stats.skipped} |`,
    "",
    `Retry distribution (retries:tasks): ${retries || "none"}`,
    `Tool denials: ${denials || "none"}`,
    `Top failure hashes: ${
      stats.topFailureHashes.map((entry) => `${entry.key}=${entry.count}`).join(", ") || "none"
    }`,
  ];
  return lines.join("\n");
}

export const statsAction = defineAction({
  name: "stats",
  description:
    "Aggregate local telemetry over all runs: pass@1, retries, cost, failure hashes, denials, landed and reverted counts.",
  inputSchema: statsInputSchema,
  async handler(input, ctx): Promise<StatsResult> {
    let enabled = true;
    try {
      const config = await loadLoopsyncConfig(ctx.repoRoot);
      enabled = config?.telemetry.enabled ?? true;
    } catch {
      // A bad config must not block read-only stats; keep the default.
    }
    const stats = await buildStats(ctx.repoRoot, {
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      enabled,
    });
    return { ...stats, markdown: renderStats(stats) };
  },
});
