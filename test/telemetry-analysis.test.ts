import { cp, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRunReport,
  buildStats,
  checkReverts,
  parseTelemetryJsonl,
  readTelemetryJsonl,
} from "../src/telemetry/analysis/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "telemetry");

const tempDirs: string[] = [];

async function repoWithFixtures(): Promise<string> {
  const dir = await makeTempDir("loopsync-analysis-");
  tempDirs.push(dir);
  await cp(FIXTURES, join(dir, ".loopsync", "telemetry"), { recursive: true });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => removeTempDir(d)));
});

describe("telemetry readers", () => {
  it("skips malformed lines and records with schema > 1 and counts them", () => {
    const text = [
      '{"schema":1,"ts":"2026-11-01T00:00:00.000Z","runId":"r","kind":"wave.start"}',
      "{broken",
      '{"schema":2,"ts":"2026-11-01T00:00:00.000Z","runId":"r","kind":"wave.start"}',
      "[1,2]",
      '"text"',
      '{"ts":"2026-11-01T00:00:00.000Z","kind":"no-schema"}',
      "",
      '{"schema":1,"ts":"2026-11-01T00:00:01.000Z","runId":"r","kind":"wave.end"}',
    ].join("\n");
    const { records, skipped } = parseTelemetryJsonl(text);
    expect(records.map((r) => r.kind)).toEqual(["wave.start", "wave.end"]);
    expect(skipped).toBe(5);
  });

  it("reports a missing file without throwing", async () => {
    const result = await readTelemetryJsonl(join(FIXTURES, "does-not-exist.jsonl"));
    expect(result).toEqual({ records: [], skipped: 0, missing: true });
  });
});

describe("buildRunReport", () => {
  it("computes every report field for a run", async () => {
    const repo = await repoWithFixtures();
    const report = await buildRunReport(repo, "run-a");
    expect(report.totals).toEqual({
      costUsd: 1,
      wallMs: 6000,
      agentMs: 4500,
      verifyMs: 500,
      tokens: { input: 20, output: 40, cacheRead: 100, cacheCreation: 20 },
      cacheHitRate: 100 / 140,
    });
    expect(report.tasks).toEqual([
      {
        taskId: "T1",
        attempts: 1,
        outcome: "passed",
        passedFirstAttempt: true,
        costUsd: 0.5,
        turns: 3,
        failureHashes: [],
      },
      {
        taskId: "T2",
        attempts: 2,
        outcome: "passed",
        passedFirstAttempt: false,
        costUsd: 0.5,
        turns: 7,
        failureHashes: ["hashA"],
      },
    ]);
    expect(report.retries).toEqual({ total: 1, byTask: { T2: 1 } });
    // Hook records exist, so tool calls come from PreToolUse hooks, not OTel.
    expect(report.toolCalls).toEqual({ Write: 2, Bash: 1 });
    expect(report.toolDenials).toEqual({ Bash: 2 });
    expect(report.guardTrips).toEqual({ no_change: 1 });
    expect(report.topFailureHashes).toEqual([{ key: "hashA", count: 1 }]);
    expect(report.apiErrors).toEqual({ total: 1, byStatus: { "529": 1 } });
    expect(report.landedShas).toEqual(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    expect(report.missing).toEqual([]);
    expect(report.skipped).toBe(2);
    expect(report.firstTs).toBe("2026-11-01T10:00:00.000Z");
    expect(report.lastTs).toBe("2026-11-01T10:10:01.000Z");
  });

  it("falls back to attempt events and OTel, and lists missing streams", async () => {
    const repo = await repoWithFixtures();
    const b = await buildRunReport(repo, "run-b");
    expect(b.missing).toEqual(["outcomes", "otel", "hooks"]);
    expect(b.tasks).toEqual([
      {
        taskId: "T1",
        attempts: 2,
        outcome: "failed",
        passedFirstAttempt: false,
        costUsd: 1,
        turns: 10,
        failureHashes: ["hashA", "hashB"],
      },
    ]);
    expect(b.toolCalls).toEqual({});
    expect(b.totals.cacheHitRate).toBe(0);

    const c = await buildRunReport(repo, "run-c");
    expect(c.missing).toEqual(["hooks"]);
    expect(c.toolCalls).toEqual({ Read: 2 });
  });

  it("returns an empty report for an unknown run", async () => {
    const repo = await repoWithFixtures();
    const report = await buildRunReport(repo, "nope");
    expect(report.missing).toEqual(["events", "outcomes", "attempts", "otel", "hooks"]);
    expect(report.tasks).toEqual([]);
    expect(report.totals.cacheHitRate).toBeNull();
  });
});

describe("buildStats", () => {
  it("aggregates the three fixture runs with exact numbers", async () => {
    const repo = await repoWithFixtures();
    const stats = await buildStats(repo);
    expect(stats).toEqual({
      runs: 3,
      runIds: ["run-c", "run-b", "run-a"],
      tasks: 5,
      passAt1: 0.6,
      retryDistribution: { "0": 3, "1": 2 },
      totalCostUsd: 3,
      costPerPassedTaskUsd: 0.75,
      passedTasks: 4,
      topFailureHashes: [
        { key: "hashA", count: 2 },
        { key: "hashB", count: 1 },
      ],
      toolDenials: { Bash: 3, Edit: 1 },
      landed: 2,
      reverted: 0,
      newlyReverted: [],
      skipped: 2,
    });
  });

  it("filters by since and limit", async () => {
    const repo = await repoWithFixtures();
    const since = await buildStats(repo, { since: "2026-11-02T00:00:00.000Z" });
    expect(since.runIds).toEqual(["run-c", "run-b"]);
    expect(since.tasks).toBe(3);
    const limited = await buildStats(repo, { limit: 1 });
    expect(limited.runIds).toEqual(["run-c"]);
    expect(limited.passAt1).toBe(1);
    await expect(buildStats(repo, { since: "not a date" })).rejects.toThrow(/since/);
    await expect(buildStats(repo, { limit: 0 })).rejects.toThrow(/limit/);
  });

  it("returns zero stats without a telemetry directory", async () => {
    const dir = await makeTempDir("loopsync-analysis-");
    tempDirs.push(dir);
    const stats = await buildStats(dir);
    expect(stats.runs).toBe(0);
    expect(stats.passAt1).toBeNull();
    expect(stats.costPerPassedTaskUsd).toBeNull();
  });
});

describe("revert check", () => {
  it("appends one reverted outcome per reverted landed commit, idempotently", async () => {
    const repo = await makeTempDir("loopsync-revert-");
    tempDirs.push(repo);
    await initRepo(repo);
    await writeFixture(repo, ".gitignore", ".loopsync/\n");
    await writeFixture(repo, "a.txt", "one\n");
    await git(repo, ["add", "."]);
    await gitCommit(repo, "base");
    await writeFixture(repo, "a.txt", "two\n");
    await git(repo, ["add", "."]);
    await gitCommit(repo, "landed change");
    const landed = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await writeFixture(repo, "b.txt", "other\n");
    await git(repo, ["add", "."]);
    await gitCommit(repo, "kept change");
    const kept = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "revert", "--no-edit", landed]);
    const revertSha = (await git(repo, ["rev-parse", "HEAD"])).trim();

    const outcome = (runId: string, sha: string) =>
      `${JSON.stringify({
        schema: 1,
        ts: "2026-11-05T00:00:00.000Z",
        runId,
        kind: "land",
        landedSha: sha,
        baseBranch: "main",
      })}\n`;
    await writeFixture(repo, ".loopsync/telemetry/r1/outcomes.jsonl", outcome("r1", landed));
    await writeFixture(repo, ".loopsync/telemetry/r2/outcomes.jsonl", outcome("r2", kept));

    // telemetry.enabled: false finds the revert but writes nothing.
    const disabled = await buildStats(repo, { enabled: false });
    expect(disabled.reverted).toBe(1);
    expect(disabled.newlyReverted).toEqual([]);
    expect(await checkReverts(repo, ["r1", "r2"], { enabled: false })).toEqual([]);
    expect(await readFile(join(repo, ".loopsync/telemetry/r1/outcomes.jsonl"), "utf8")).toBe(
      outcome("r1", landed)
    );

    const first = await buildStats(repo);
    expect(first.landed).toBe(2);
    expect(first.reverted).toBe(1);
    expect(first.newlyReverted).toEqual([
      { runId: "r1", landedSha: landed, revertSha, ref: "main" },
    ]);

    const second = await buildStats(repo);
    expect(second.reverted).toBe(1);
    expect(second.newlyReverted).toEqual([]);
    expect(await checkReverts(repo, ["r1", "r2"])).toEqual([]);

    const lines = (await readFile(join(repo, ".loopsync/telemetry/r1/outcomes.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const reverted = lines.filter((l) => l.kind === "reverted");
    expect(reverted).toHaveLength(1);
    expect(reverted[0]).toMatchObject({ schema: 1, runId: "r1", landedSha: landed, revertSha });
    const r2 = await readFile(join(repo, ".loopsync/telemetry/r2/outcomes.jsonl"), "utf8");
    expect(r2).not.toContain('"reverted"');
  });

  it("accepts only 7-40 hex SHAs in revert messages", async () => {
    const repo = await makeTempDir("loopsync-revert-sha-");
    tempDirs.push(repo);
    await initRepo(repo);
    await writeFixture(repo, ".gitignore", ".loopsync/\n");
    await git(repo, ["add", "."]);
    await gitCommit(repo, "base");
    const tooLong = "a".repeat(41);
    const tooShort = "abcdef";
    const withSuffix = "b".repeat(40);
    const short = "c".repeat(7);
    for (const sha of [tooLong, tooShort, `${withSuffix}xyz`, short]) {
      await git(repo, [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "--allow-empty",
        "-m",
        `Revert\n\nThis reverts commit ${sha}.`,
      ]);
    }
    const lines = [tooLong, tooShort, withSuffix, short]
      .map((sha, i) =>
        JSON.stringify({
          schema: 1,
          ts: "2026-11-05T00:00:00.000Z",
          runId: `s${i}`,
          kind: "land",
          landedSha: sha,
        })
      );
    for (const [i, line] of lines.entries()) {
      await writeFixture(repo, `.loopsync/telemetry/s${i}/outcomes.jsonl`, `${line}\n`);
    }
    const written = await checkReverts(repo, ["s0", "s1", "s2", "s3"]);
    expect(written.map((r) => r.landedSha)).toEqual([short]);
  });
});
