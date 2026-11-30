import { z } from "zod";
import { defineAction } from "./define-action.js";
import { loadLoopsyncConfig } from "../adapters/detector.js";
import {
  buildCrossRepoStats,
  buildStats,
  type CrossRepoTelemetryStats,
  type RepoStatsEntry,
  type TelemetryStats,
} from "../telemetry/analysis/index.js";
import { readRegistry } from "../telemetry/registry.js";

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
    /**
     * `repo` (default): this repo only. `all`: every repo in the machine-wide registry; adds
     * `repos` and `missingRepos`.
     */
    scope: z.enum(["repo", "all"]).optional(),
  })
  .strict();

export interface StatsResult extends TelemetryStats {
  /** Per-repo totals; only with `scope: "all"`. */
  repos?: RepoStatsEntry[];
  /** Registered repos whose root or `.loopsync/telemetry/` is missing; only with `scope: "all"`. */
  missingRepos?: string[];
  /** Short text summary; the CLI prints it without `--json`. */
  markdown: string;
}

function usd(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(4)}`;
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function renderStats(stats: TelemetryStats | CrossRepoTelemetryStats): string {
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
    `| pass@1 | ${percent(stats.passAt1)} |`,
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
  if ("repos" in stats) {
    lines.push(
      "",
      "| Repo | Runs | pass@1 | Cost | Landed | Reverted |",
      "| :--- | ---: | ---: | ---: | ---: | ---: |"
    );
    for (const repo of stats.repos) {
      lines.push(
        `| ${repo.root} | ${repo.runs} | ${percent(repo.passAt1)} | ${usd(repo.costUsd)} | ` +
          `${repo.landed} | ${repo.reverted} |`
      );
    }
    lines.push("", `Missing repos: ${stats.missingRepos.join(", ") || "none"}`);
  }
  return lines.join("\n");
}

async function telemetryEnabled(repoRoot: string): Promise<boolean> {
  try {
    const config = await loadLoopsyncConfig(repoRoot);
    return config?.telemetry.enabled ?? true;
  } catch {
    // A bad config must not block read-only stats; keep the default.
    return true;
  }
}

export const statsAction = defineAction({
  name: "stats",
  description:
    "Aggregate local telemetry over all runs: pass@1, retries, cost, failure hashes, denials, landed and reverted counts. scope=all reads every registered repo.",
  inputSchema: statsInputSchema,
  async handler(input, ctx): Promise<StatsResult> {
    const window = {
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    };
    if (input.scope === "all") {
      const registry = await readRegistry();
      const targets = [];
      for (const entry of registry.repos) {
        targets.push({ root: entry.root, enabled: await telemetryEnabled(entry.root) });
      }
      const stats = await buildCrossRepoStats(targets, window);
      return { ...stats, markdown: renderStats(stats) };
    }
    const stats = await buildStats(ctx.repoRoot, {
      ...window,
      enabled: await telemetryEnabled(ctx.repoRoot),
    });
    return { ...stats, markdown: renderStats(stats) };
  },
});
