import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { judgeLabelAction, judgeLabelInputSchema } from "../src/actions/judge-label.js";
import type { JudgeEvalRecord } from "../src/verify/judge.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const EVAL_LOG = ".loopsync/judge-eval.jsonl";

function makeRecord(overrides: Partial<JudgeEvalRecord> = {}): JudgeEvalRecord {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    runId: "run-1",
    commitSha: "sha-1",
    mode: "shadow",
    model: "judge-small",
    judgeVerdict: "pass",
    confidence: 0.9,
    latencyMs: 100,
    estimatedCostUsd: 0.001,
    tier1Outcome: "pass",
    ciOutcome: null,
    humanPrOutcome: null,
    ...overrides,
  };
}

describe("judge-label action", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-judge-label-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("defaults to a human label and leaves other runs untouchable", async () => {
    await writeFixture(
      dir,
      EVAL_LOG,
      [
        JSON.stringify(makeRecord()),
        JSON.stringify(makeRecord({ runId: "other-run" })),
      ].join("\n") + "\n"
    );

    const result = await judgeLabelAction.handler(
      { runId: "run-1", outcome: "fail" },
      { repoRoot: dir }
    );

    expect(result).toEqual({
      runId: "run-1",
      outcome: "fail",
      source: "human",
      labeled: 1,
      evalLogPath: join(dir, EVAL_LOG),
    });
    const lines = (await readFile(join(dir, EVAL_LOG), "utf8")).split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      humanPrOutcome: "fail",
      ciOutcome: null,
    });
    expect(JSON.parse(lines[1]!)).toMatchObject({
      runId: "other-run",
      humanPrOutcome: null,
    });
  });

  it("labels CI outcomes for the requested sha", async () => {
    await writeFixture(
      dir,
      EVAL_LOG,
      [
        JSON.stringify(makeRecord({ commitSha: "sha-a" })),
        JSON.stringify(makeRecord({ commitSha: "sha-b" })),
      ].join("\n") + "\n"
    );

    const result = await judgeLabelAction.handler(
      { runId: "run-1", outcome: "pass", source: "ci", sha: "sha-b" },
      { repoRoot: dir }
    );

    expect(result.labeled).toBe(1);
    expect(result.source).toBe("ci");
    const lines = (await readFile(join(dir, EVAL_LOG), "utf8")).split("\n");
    expect(JSON.parse(lines[0]!).ciOutcome).toBeNull();
    expect(JSON.parse(lines[1]!).ciOutcome).toBe("pass");
  });

  it("returns zero labels when the eval log is missing", async () => {
    const result = await judgeLabelAction.handler(
      { runId: "run-1", outcome: "pass" },
      { repoRoot: dir }
    );

    expect(result.labeled).toBe(0);
    expect(result.evalLogPath).toBe(join(dir, EVAL_LOG));
    expect(judgeLabelInputSchema.parse({ runId: "run-1", outcome: "pass" }).source).toBe(
      "human"
    );
  });
});
