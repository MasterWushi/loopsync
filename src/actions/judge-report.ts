import { readFile } from "node:fs/promises";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { judgeEvalRecordSchema, resolveEvalLogPath } from "../verify/judge.js";

export const judgeReportInputSchema = z
  .object({
    evalLogPath: z.string().min(1).optional(),
  })
  .strict();

const REPORT_RECORD_SCHEMA = judgeEvalRecordSchema.extend({
  confidence: z.number().min(0).max(1).nullable().default(null),
  latencyMs: z.number().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  tier1Outcome: z.enum(["pass", "fail"]).default("pass"),
  ciOutcome: z.enum(["pass", "fail"]).nullable().default(null),
  humanPrOutcome: z.enum(["pass", "fail"]).nullable().default(null),
});

export interface JudgeMetrics {
  total: number;
  labeled: number;
  kappaSamples: number;
  kappa: number | null;
  falsePassRate: number;
  falseFailRate: number;
  escalationRate: number;
  p95LatencyMs: number;
  averageCostUsd: number;
  malformedLines: number;
}

export interface JudgeReadinessCheck {
  name: string;
  value: number | null;
  target: string;
  passed: boolean;
}

export interface JudgeReportResult {
  metrics: JudgeMetrics;
  checks: JudgeReadinessCheck[];
  ready: boolean;
  markdown: string;
}

const READINESS_TARGETS = {
  samples: 50,
  kappa: 0.75,
  falsePassRate: 0.02,
  falseFailRate: 0.1,
  escalationRate: 0.2,
  p95LatencyMs: 1500,
  averageCostUsd: 0.01,
} as const;

/** Nearest-rank percentile; 0 for an empty sample. */
export function nearestRankPercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(percentile * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

/** Cohen's kappa for the judge pass/fail verdict against the human/CI label. */
export function cohensKappa(
  records: ReadonlyArray<{ judgeVerdict: string; label: "pass" | "fail" }>
): number | null {
  const eligible = records.filter(
    (record) => record.judgeVerdict === "pass" || record.judgeVerdict === "fail"
  );
  if (eligible.length === 0) {
    return null;
  }
  let observedAgreement = 0;
  let judgePasses = 0;
  let labelPasses = 0;
  for (const record of eligible) {
    const judgePass = record.judgeVerdict === "pass";
    const labelPass = record.label === "pass";
    if (judgePass === labelPass) {
      observedAgreement += 1;
    }
    if (judgePass) {
      judgePasses += 1;
    }
    if (labelPass) {
      labelPasses += 1;
    }
  }
  const total = eligible.length;
  const po = observedAgreement / total;
  const judgePassRate = judgePasses / total;
  const labelPassRate = labelPasses / total;
  const pe =
    judgePassRate * labelPassRate + (1 - judgePassRate) * (1 - labelPassRate);
  if (pe === 1) {
    return po === 1 ? 1 : 0;
  }
  return (po - pe) / (1 - pe);
}

export function computeJudgeMetrics(
  records: ReadonlyArray<z.infer<typeof REPORT_RECORD_SCHEMA>>,
  malformedLines: number
): JudgeMetrics {
  let labeled = 0;
  let labeledPasses = 0;
  let labeledFails = 0;
  let falsePasses = 0;
  let falseFails = 0;
  let escalations = 0;
  let costTotal = 0;
  const kappaRecords: Array<{ judgeVerdict: string; label: "pass" | "fail" }> = [];
  const latencies: number[] = [];

  for (const record of records) {
    const label = record.humanPrOutcome ?? record.ciOutcome;
    if (label !== null) {
      labeled += 1;
      if (label === "pass") {
        labeledPasses += 1;
      } else {
        labeledFails += 1;
      }
      if (record.judgeVerdict === "pass" && label === "fail") {
        falsePasses += 1;
      }
      if (record.judgeVerdict === "fail" && label === "pass") {
        falseFails += 1;
      }
      kappaRecords.push({ judgeVerdict: record.judgeVerdict, label });
    }
    if (record.judgeVerdict === "escalate") {
      escalations += 1;
    }
    latencies.push(record.latencyMs);
    costTotal += record.estimatedCostUsd;
  }

  const total = records.length;
  return {
    total,
    labeled,
    kappaSamples: kappaRecords.length,
    kappa: cohensKappa(kappaRecords),
    falsePassRate: labeledFails === 0 ? 0 : falsePasses / labeledFails,
    falseFailRate: labeledPasses === 0 ? 0 : falseFails / labeledPasses,
    escalationRate: total === 0 ? 0 : escalations / total,
    p95LatencyMs: nearestRankPercentile(latencies, 0.95),
    averageCostUsd: total === 0 ? 0 : costTotal / total,
    malformedLines,
  };
}

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function renderJudgeReport(metrics: JudgeMetrics, checks: JudgeReadinessCheck[]): string {
  const lines: string[] = [
    "# Judge evaluation report",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Records | ${metrics.total} |`,
    `| Labeled (human PR or CI) | ${metrics.labeled} |`,
    `| Kappa samples | ${metrics.kappaSamples} |`,
    `| Cohen's kappa | ${metrics.kappa === null ? "n/a" : metrics.kappa.toFixed(3)} |`,
    `| False pass rate | ${percent(metrics.falsePassRate)} |`,
    `| False fail rate | ${percent(metrics.falseFailRate)} |`,
    `| Escalation rate | ${percent(metrics.escalationRate)} |`,
    `| p95 latency | ${metrics.p95LatencyMs} ms |`,
    `| Average cost | $${metrics.averageCostUsd.toFixed(4)} |`,
    `| Malformed lines | ${metrics.malformedLines} |`,
    "",
    "| Check | Value | Target | Result |",
    "| :--- | ---: | :--- | :--- |",
  ];
  for (const check of checks) {
    lines.push(
      `| ${check.name} | ${check.value === null ? "n/a" : check.value} | ` +
        `${check.target} | ${check.passed ? "pass" : "fail"} |`
    );
  }
  return lines.join("\n");
}

export const judgeReportAction = defineAction({
  name: "judge-report",
  description:
    "Report Tier 3 judge calibration metrics and readiness from the shadow eval log.",
  inputSchema: judgeReportInputSchema,
  async handler(input, ctx): Promise<JudgeReportResult> {
    const config =
      (await loadLoopsyncConfig(ctx.repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const evalLogPath = input.evalLogPath ?? config.verification.tier3.evalLogPath;
    const target = resolveEvalLogPath(ctx.repoRoot, evalLogPath);

    let raw: string;
    try {
      raw = await readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `Judge eval log not found at ${target}; enable verification.tier3 and run verify first.`
        );
      }
      throw error;
    }

    let malformedLines = 0;
    const records: Array<z.infer<typeof REPORT_RECORD_SCHEMA>> = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) {
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        malformedLines += 1;
        continue;
      }
      const parsed = REPORT_RECORD_SCHEMA.safeParse(parsedJson);
      if (!parsed.success) {
        malformedLines += 1;
        continue;
      }
      records.push(parsed.data);
    }

    const metrics = computeJudgeMetrics(records, malformedLines);
    const checks: JudgeReadinessCheck[] = [
      {
        name: "n",
        value: metrics.labeled,
        target: `>= ${READINESS_TARGETS.samples}`,
        passed: metrics.labeled >= READINESS_TARGETS.samples,
      },
      {
        name: "kappa",
        value: metrics.kappa,
        target: `>= ${READINESS_TARGETS.kappa}`,
        passed:
          metrics.kappa !== null && metrics.kappa >= READINESS_TARGETS.kappa,
      },
      {
        name: "fpr",
        value: metrics.falsePassRate,
        target: `<= ${READINESS_TARGETS.falsePassRate}`,
        passed: metrics.falsePassRate <= READINESS_TARGETS.falsePassRate,
      },
      {
        name: "ffr",
        value: metrics.falseFailRate,
        target: `<= ${READINESS_TARGETS.falseFailRate}`,
        passed: metrics.falseFailRate <= READINESS_TARGETS.falseFailRate,
      },
      {
        name: "escalation",
        value: metrics.escalationRate,
        target: `<= ${READINESS_TARGETS.escalationRate}`,
        passed: metrics.escalationRate <= READINESS_TARGETS.escalationRate,
      },
      {
        name: "p95",
        value: metrics.p95LatencyMs,
        target: `<= ${READINESS_TARGETS.p95LatencyMs} ms`,
        passed: metrics.p95LatencyMs <= READINESS_TARGETS.p95LatencyMs,
      },
      {
        name: "cost",
        value: metrics.averageCostUsd,
        target: `<= $${READINESS_TARGETS.averageCostUsd}`,
        passed: metrics.averageCostUsd <= READINESS_TARGETS.averageCostUsd,
      },
    ];
    const ready = checks.every((check) => check.passed);

    return {
      metrics,
      checks,
      ready,
      markdown: renderJudgeReport(metrics, checks),
    };
  },
});
