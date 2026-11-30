import { z } from "zod";
import { defineAction } from "./define-action.js";
import { buildRunReport, type RunReport } from "../telemetry/analysis/index.js";

export const reportInputSchema = z
  .object({
    runId: z.string().min(1),
  })
  .strict();

export interface ReportResult extends RunReport {
  /** Short text table; the CLI prints it without `--json`. */
  markdown: string;
}

function usd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function rate(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function counts(map: Record<string, number>): string {
  const entries = Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length === 0 ? "none" : entries.map(([key, count]) => `${key}=${count}`).join(", ");
}

export function renderRunReport(report: RunReport): string {
  const { totals } = report;
  const tokens = totals.tokens;
  const lines: string[] = [
    `# Run report: ${report.runId}`,
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Cost | ${usd(totals.costUsd)} |`,
    `| Wall | ${totals.wallMs} ms |`,
    `| Agent | ${totals.agentMs} ms |`,
    `| Verify | ${totals.verifyMs} ms |`,
    `| Tokens in/out | ${tokens.input}/${tokens.output} |`,
    `| Tokens cache read/create | ${tokens.cacheRead}/${tokens.cacheCreation} |`,
    `| Cache hit rate | ${rate(totals.cacheHitRate)} |`,
    `| Retries | ${report.retries.total} |`,
    `| API errors | ${report.apiErrors.total} |`,
    `| Skipped lines | ${report.skipped} |`,
    "",
    "| Task | Attempts | Outcome | Cost | Turns | Failure hashes |",
    "| :--- | ---: | :--- | ---: | ---: | :--- |",
  ];
  for (const task of report.tasks) {
    lines.push(
      `| ${task.taskId} | ${task.attempts} | ${task.outcome} | ${usd(task.costUsd)} | ` +
        `${task.turns} | ${task.failureHashes.join(", ") || "-"} |`
    );
  }
  lines.push(
    "",
    `Tool calls: ${counts(report.toolCalls)}`,
    `Tool denials: ${counts(report.toolDenials)}`,
    `Guard trips: ${counts(report.guardTrips)}`,
    `Top failure hashes: ${
      report.topFailureHashes.map((entry) => `${entry.key}=${entry.count}`).join(", ") || "none"
    }`,
    `Missing streams: ${report.missing.join(", ") || "none"}`
  );
  return lines.join("\n");
}

export const reportAction = defineAction({
  name: "report",
  description:
    "Report one run's local telemetry: cost, time, tokens, per-task attempts, retries, tools, guards, failures.",
  inputSchema: reportInputSchema,
  async handler(input, ctx): Promise<ReportResult> {
    const report = await buildRunReport(ctx.repoRoot, input.runId);
    return { ...report, markdown: renderRunReport(report) };
  },
});
