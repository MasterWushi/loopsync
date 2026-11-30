import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { judgeReportAction } from "../src/actions/judge-report.js";
import type { JudgeEvalRecord } from "../src/verify/judge.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

function makeRecord(overrides: Partial<JudgeEvalRecord> = {}): JudgeEvalRecord {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    runId: "run-1",
    commitSha: "sha-1",
    mode: "shadow",
    model: "judge-small",
    judgeVerdict: "pass",
    confidence: 0.95,
    latencyMs: 100,
    estimatedCostUsd: 0.001,
    tier1Outcome: "pass",
    ciOutcome: null,
    humanPrOutcome: null,
    ...overrides,
  };
}

const EVAL_LOG = ".loopsync/judge-eval.jsonl";

async function writeLog(
  dir: string,
  records: readonly JudgeEvalRecord[],
  extraLines: readonly string[] = []
): Promise<void> {
  const lines = [...records.map((record) => JSON.stringify(record)), ...extraLines];
  await writeFixture(dir, EVAL_LOG, `${lines.join("\n")}\n`);
}

describe("judge report", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-judge-report-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("computes Cohen's kappa from a hand-checked 2x2 table", async () => {
    const records: JudgeEvalRecord[] = [
      ...Array.from({ length: 4 }, () =>
        makeRecord({ judgeVerdict: "pass", humanPrOutcome: "pass" })
      ),
      ...Array.from({ length: 4 }, () =>
        makeRecord({ judgeVerdict: "fail", humanPrOutcome: "fail" })
      ),
      makeRecord({ judgeVerdict: "pass", humanPrOutcome: "fail" }),
      makeRecord({ judgeVerdict: "fail", humanPrOutcome: "pass" }),
    ];
    await writeLog(dir, records);

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    // po = 0.8, pe = 0.5 -> kappa = (0.8 - 0.5) / (1 - 0.5) = 0.6
    expect(result.metrics.kappa).toBeCloseTo(0.6, 10);
    expect(result.metrics.total).toBe(10);
    expect(result.metrics.labeled).toBe(10);
    expect(result.metrics.kappaSamples).toBe(10);
    expect(result.metrics.falsePassRate).toBeCloseTo(0.2, 10);
    expect(result.metrics.falseFailRate).toBeCloseTo(0.2, 10);
    expect(result.markdown).toContain("Cohen's kappa");
    expect(result.markdown).toContain("0.600");
  });

  it("returns kappa 1 for perfect agreement", async () => {
    const records: JudgeEvalRecord[] = [
      ...Array.from({ length: 3 }, () =>
        makeRecord({ judgeVerdict: "pass", ciOutcome: "pass" })
      ),
      ...Array.from({ length: 2 }, () =>
        makeRecord({ judgeVerdict: "fail", ciOutcome: "fail" })
      ),
    ];
    await writeLog(dir, records);

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    expect(result.metrics.kappa).toBe(1);
    expect(result.metrics.falsePassRate).toBe(0);
    expect(result.metrics.falseFailRate).toBe(0);
  });

  it("uses human PR outcomes before CI outcomes and counts escalations separately", async () => {
    const records: JudgeEvalRecord[] = [
      makeRecord({
        judgeVerdict: "fail",
        ciOutcome: "pass",
        humanPrOutcome: "fail",
        latencyMs: 100,
        estimatedCostUsd: 0.001,
      }),
      makeRecord({
        judgeVerdict: "pass",
        ciOutcome: "fail",
        humanPrOutcome: "pass",
        latencyMs: 100,
        estimatedCostUsd: 0.001,
      }),
      ...Array.from({ length: 18 }, () =>
        makeRecord({
          judgeVerdict: "pass",
          humanPrOutcome: "pass",
          latencyMs: 100,
          estimatedCostUsd: 0.001,
        })
      ),
      makeRecord({
        judgeVerdict: "escalate",
        confidence: null,
        latencyMs: 2000,
        estimatedCostUsd: 0.01,
      }),
      makeRecord({
        judgeVerdict: "escalate",
        confidence: null,
        latencyMs: 2000,
        estimatedCostUsd: 0.01,
      }),
    ];
    await writeLog(dir, records);

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    expect(result.metrics.total).toBe(22);
    expect(result.metrics.labeled).toBe(20);
    expect(result.metrics.kappaSamples).toBe(20);
    expect(result.metrics.kappa).toBe(1);
    expect(result.metrics.escalationRate).toBeCloseTo(2 / 22, 10);
    // Nearest rank: ceil(0.95 * 22) = 21 -> the 21st sorted value is 2000ms.
    expect(result.metrics.p95LatencyMs).toBe(2000);
    expect(result.metrics.averageCostUsd).toBeCloseTo(
      (20 * 0.001 + 2 * 0.01) / 22,
      10
    );
    expect(result.metrics.falsePassRate).toBe(0);
    expect(result.metrics.falseFailRate).toBe(0);
  });

  it("skips and counts malformed lines", async () => {
    await writeLog(
      dir,
      [
        makeRecord({ judgeVerdict: "pass", humanPrOutcome: "pass" }),
        makeRecord({ judgeVerdict: "fail", humanPrOutcome: "fail" }),
      ],
      ["not json", JSON.stringify({ runId: "missing-fields" }), ""]
    );

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    expect(result.metrics.total).toBe(2);
    expect(result.metrics.malformedLines).toBe(2);
    expect(result.metrics.kappa).toBe(1);
    expect(result.markdown).toContain("Malformed lines | 2");
  });

  it("is ready when every calibration target passes", async () => {
    const records = Array.from({ length: 60 }, () =>
      makeRecord({
        judgeVerdict: "pass",
        humanPrOutcome: "pass",
        confidence: 0.95,
        latencyMs: 500,
        estimatedCostUsd: 0.002,
      })
    );
    await writeLog(dir, records);

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    expect(result.checks.map((check) => check.name)).toEqual([
      "n",
      "kappa",
      "fpr",
      "ffr",
      "escalation",
      "p95",
      "cost",
    ]);
    expect(result.ready).toBe(true);
    expect(result.checks.every((check) => check.passed)).toBe(true);
    expect(result.markdown).toContain("pass");
    expect("passed" in result).toBe(false);
    expect("ok" in result).toBe(false);
  });

  it("is not ready when sample size and kappa miss their targets", async () => {
    const records: JudgeEvalRecord[] = [
      ...Array.from({ length: 4 }, () =>
        makeRecord({ judgeVerdict: "pass", humanPrOutcome: "pass" })
      ),
      ...Array.from({ length: 4 }, () =>
        makeRecord({ judgeVerdict: "fail", humanPrOutcome: "fail" })
      ),
      makeRecord({ judgeVerdict: "pass", humanPrOutcome: "fail" }),
      makeRecord({ judgeVerdict: "fail", humanPrOutcome: "pass" }),
    ];
    await writeLog(dir, records);

    const result = await judgeReportAction.handler({}, { repoRoot: dir });
    expect(result.ready).toBe(false);
    expect(result.checks.find((check) => check.name === "n")?.passed).toBe(false);
    expect(result.checks.find((check) => check.name === "kappa")?.passed).toBe(false);
  });

  it("fails clearly when the eval log does not exist", async () => {
    await expect(judgeReportAction.handler({}, { repoRoot: dir })).rejects.toThrow(
      /Judge eval log not found/
    );
  });
});
