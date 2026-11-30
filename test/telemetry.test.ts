import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendTelemetry,
  createTelemetryContext,
  emitEvent,
  emitOutcome,
  emitRedaction,
  flushTelemetry,
  telemetryDirectory,
  telemetryStreamPath,
  type TelemetryOutcomeKind,
} from "../src/telemetry/index.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

async function readLines(path: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(path, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("telemetry writer", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("stores streams under .loopsync/telemetry/<runId>/", () => {
    expect(telemetryDirectory(dir, "r1")).toBe(join(dir, ".loopsync", "telemetry", "r1"));
    expect(telemetryStreamPath(dir, "r1", "events")).toBe(
      join(dir, ".loopsync", "telemetry", "r1", "events.jsonl")
    );
  });

  it("writes one line with the common fields", async () => {
    const ctx = createTelemetryContext({
      repoRoot: dir,
      runId: "r1",
      taskId: "T1",
      attempt: 2,
      wave: 1,
      gitSha: "abc123",
    });
    await emitEvent(ctx, "attempt.end", { exitCode: 0, outcome: "passed" });
    const [record] = await readLines(telemetryStreamPath(dir, "r1", "events"));
    expect(record).toMatchObject({
      schema: 1,
      runId: "r1",
      kind: "attempt.end",
      taskId: "T1",
      attempt: 2,
      wave: 1,
      gitSha: "abc123",
      exitCode: 0,
      outcome: "passed",
    });
    expect(new Date(record?.ts as string).toISOString()).toBe(record?.ts);
  });

  it("keeps identity fields when fields try to override them", async () => {
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1" });
    await emitOutcome(ctx, "land", { schema: 9, runId: "other", kind: "x", taskId: "T2" });
    const [record] = await readLines(telemetryStreamPath(dir, "r1", "outcomes"));
    expect(record).toMatchObject({ schema: 1, runId: "r1", kind: "land", taskId: "T2" });
  });

  it("accepts reverted as an outcome kind", async () => {
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1" });
    const kind: TelemetryOutcomeKind = "reverted";
    await emitOutcome(ctx, kind, { landedSha: "abc1234" });
    const [record] = await readLines(telemetryStreamPath(dir, "r1", "outcomes"));
    expect(record).toMatchObject({ kind: "reverted", landedSha: "abc1234" });
  });

  it("redacts secrets in every field and logs a redaction event", async () => {
    const token = `ghp_${"A".repeat(24)}`;
    const key = `sk-ant-${"b".repeat(24)}`;
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1", taskId: token });
    await emitOutcome(ctx, "review", {
      summary: `found ${token}`,
      nested: { list: [key, "plain"] },
    });
    const raw = await readFile(telemetryStreamPath(dir, "r1", "outcomes"), "utf8");
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(key);
    const [record] = await readLines(telemetryStreamPath(dir, "r1", "outcomes"));
    expect(record?.summary).toBe("found [REDACTED:github-token]");
    expect(record?.nested).toEqual({ list: ["[REDACTED:anthropic-key]", "plain"] });

    const events = await readLines(telemetryStreamPath(dir, "r1", "events"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "redaction",
      where: "telemetry.outcomes.review",
      count: 3,
    });
  });

  it("emitRedaction writes only when the count is above zero", async () => {
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1" });
    await emitRedaction(ctx, "logs", 0);
    await emitRedaction(ctx, "receipt", 2);
    const events = await readLines(telemetryStreamPath(dir, "r1", "events"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "redaction", where: "receipt", count: 2 });
  });

  it("writes nothing when telemetry is disabled", async () => {
    const ctx = createTelemetryContext({
      repoRoot: dir,
      runId: "r1",
      config: { enabled: false },
    });
    await emitEvent(ctx, "wave.start", { wave: 1 });
    await emitOutcome(ctx, "land", {});
    await expect(readFile(telemetryStreamPath(dir, "r1", "events"))).rejects.toThrow();
    await expect(readFile(telemetryDirectory(dir, "r1"))).rejects.toThrow();
  });

  it("does not throw when the directory cannot be written", async () => {
    // A file where the .loopsync directory should be makes mkdir fail.
    await writeFile(join(dir, ".loopsync"), "not a directory", "utf8");
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1" });
    await expect(emitEvent(ctx, "clean", {})).resolves.toBeUndefined();
    await expect(
      appendTelemetry({ repoRoot: dir, runId: "../bad" }, "events", "clean")
    ).resolves.toBeUndefined();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(emitEvent(ctx, "clean", { circular, big: 1n })).resolves.toBeUndefined();
    await flushTelemetry();
  });

  it("serializes 50 parallel appends into 50 valid lines", async () => {
    const ctx = createTelemetryContext({ repoRoot: dir, runId: "r1" });
    const payload = "x".repeat(20_000);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => emitEvent(ctx, "verify.check", { i, payload }))
    );
    const raw = await readFile(telemetryStreamPath(dir, "r1", "events"), "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(50);
    const indexes = lines.map((line) => {
      const record = JSON.parse(line) as { i: number; payload: string; kind: string };
      expect(record.kind).toBe("verify.check");
      expect(record.payload).toBe(payload);
      return record.i;
    });
    expect(indexes.sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });
});
