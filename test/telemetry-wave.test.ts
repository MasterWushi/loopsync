import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeWave, waveInputSchema, type WaveDeps } from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import {
  readTasks,
  runDirectory,
  tasksJsonSchema,
  writeRunState,
  writeTasks,
  type Task,
} from "../src/state/store.js";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "telem1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };
const SECRET = `ghp_${"a1B2c3D4e5".repeat(3)}`;

type EventRecord = Record<string, unknown> & {
  schema: number;
  kind: string;
  runId: string;
  taskId?: string;
  attempt?: number;
  wave?: number;
  gitSha?: string;
};

async function setupRun(
  root: string,
  tasks: Array<Partial<Task> & { id: string; title: string }>,
  extraConfig: Record<string, unknown> = {}
): Promise<{ repo: string; preWaveSha: string; worktreePath: string }> {
  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n");
  await writeFixture(
    repo,
    "loopsync.json",
    JSON.stringify({
      harness: { model: "test-model" },
      verification: {
        tier1: [
          { id: "ok", cmd: `echo token ${SECRET}`, timeoutSec: 10, required: true },
        ],
      },
      ...extraConfig,
    })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");

  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  await writeFixture(runDirectory(repo, RUN_ID), "SPEC.md", "# SPEC\n");
  await writeTasks(
    repo,
    RUN_ID,
    tasksJsonSchema.parse({
      runId: RUN_ID,
      specSha256: "0".repeat(64),
      baseBranch: "main",
      currentWave: 0,
      tasks: tasks.map((task) => ({
        wave: 0,
        dependsOn: [],
        ownedPaths: [],
        status: "pending",
        attempts: 0,
        failureHashes: [],
        commitSha: null,
        ...task,
      })),
    })
  );
  const now = new Date().toISOString();
  await writeRunState(repo, RUN_ID, {
    runId: RUN_ID,
    baseBranch: "main",
    baseSha: worktree.baseSha,
    worktreePath: worktree.path,
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });
  return { repo, preWaveSha: worktree.baseSha, worktreePath: worktree.path };
}

/** Fake Claude: records its argv, writes `task-<id>.txt`, and commits. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-claude.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'printf "%s\\n" "$@" > "$(pwd).argv"',
      "dir=$(pwd)",
      "task=${dir##*--}",
      'printf "work\\n" > "task-$task.txt"',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake" >/dev/null',
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

/**
 * Fake Claude that also prints the report registered for its task id to stdout. Tasks with
 * no registered report end without one, like a worker that ignored the WorkerReport rule.
 */
async function writeReportHarness(
  root: string,
  reports: Record<string, string>
): Promise<string> {
  const path = join(root, "fake-claude-report.sh");
  const cases: string[] = [];
  for (const [taskId, report] of Object.entries(reports)) {
    const reportPath = join(root, `report-${taskId}.json`);
    await writeFile(reportPath, report);
    cases.push(`  ${taskId}) cat ${JSON.stringify(reportPath)} ;;`);
  }
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'printf "%s\\n" "$@" > "$(pwd).argv"',
      "dir=$(pwd)",
      "task=${dir##*--}",
      'printf "work\\n" > "task-$task.txt"',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake" >/dev/null',
      'case "$task" in',
      ...cases,
      "esac",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

function fencedReport(report: Record<string, unknown>): string {
  return ["```json", JSON.stringify(report), "```", ""].join("\n");
}

async function runWave(repo: string) {
  return executeWave(
    waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4 }),
    { repoRoot: repo },
    NO_WAIT
  );
}

async function readEvents(repo: string): Promise<EventRecord[]> {
  await flushTelemetry();
  const text = await readFile(telemetryStreamPath(repo, RUN_ID, "events"), "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EventRecord);
}

describe("wave and verify telemetry", () => {
  let root: string;
  let savedClaudeBin: string | undefined;
  let savedPiBin: string | undefined;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-telemetry-wave-");
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
    savedPiBin = process.env.LOOPSYNC_PI_BIN;
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
  });

  afterEach(async () => {
    if (savedClaudeBin === undefined) delete process.env.LOOPSYNC_CLAUDE_BIN;
    else process.env.LOOPSYNC_CLAUDE_BIN = savedClaudeBin;
    if (savedPiBin === undefined) delete process.env.LOOPSYNC_PI_BIN;
    else process.env.LOOPSYNC_PI_BIN = savedPiBin;
    await removeTempDir(root);
  });

  it("records one passing and one failing task, then the retry that passes", async () => {
    const fixture = await setupRun(root, [
      { id: "T1", title: "Passes" },
      { id: "T2", title: "Fails the owned-path guard", ownedPaths: ["src/**"] },
    ]);

    const first = await runWave(fixture.repo);
    expect(first.action).toBe("failed");
    expect(first.tasks.find((task) => task.taskId === "T2")?.status).toBe("failed");

    // The worker passed the configured model to Claude.
    const argv = await readFile(`${join(fixture.repo, ".loopsync", "worktrees", `${RUN_ID}--T1`)}.argv`, "utf8");
    const args = argv.split("\n");
    expect(args[args.indexOf("--model") + 1]).toBe("test-model");

    let events = await readEvents(fixture.repo);
    for (const event of events) {
      expect(event.schema).toBe(1);
      expect(event.runId).toBe(RUN_ID);
      expect(event.wave).toBe(0);
    }
    const kinds = (kind: string) => events.filter((event) => event.kind === kind);

    const [waveStart] = kinds("wave.start");
    expect(waveStart).toMatchObject({
      gitSha: fixture.preWaveSha,
      harness: "claude",
      model: "test-model",
      taskIds: ["T1", "T2"],
      taskCount: 2,
      attempts: { T1: 1, T2: 1 },
    });
    expect(kinds("attempt.start").map((event) => [event.taskId, event.attempt]).sort()).toEqual([
      ["T1", 1],
      ["T2", 1],
    ]);
    const ends = kinds("attempt.end");
    expect(ends.find((event) => event.taskId === "T1")).toMatchObject({
      attempt: 1,
      exitCode: 0,
      timedOut: false,
      outcome: "passed",
      gitSha: fixture.preWaveSha,
    });
    expect(ends.find((event) => event.taskId === "T2")).toMatchObject({
      attempt: 1,
      exitCode: 0,
      outcome: "failed",
    });
    expect(typeof ends[0]?.durationMs).toBe("number");
    expect(kinds("guard.trip")).toEqual([
      expect.objectContaining({
        taskId: "T2",
        attempt: 1,
        guard: "owned_path",
        paths: ["task-T2.txt"],
        gitSha: fixture.preWaveSha,
      }),
    ]);
    expect(kinds("retry")).toEqual([
      expect.objectContaining({ taskId: "T2", attempt: 1, nextAttempt: 2 }),
    ]);
    expect(kinds("verify.check")).toHaveLength(0);
    expect(kinds("wave.end")).toEqual([
      expect.objectContaining({
        status: "failed",
        passed: false,
        counts: { completed: 0, failed: 1, blocked: 0, skipped: 1 },
      }),
    ]);

    // Fix the task, then run the wave again: T1 is still on attempt 1, T2 is on attempt 2.
    const tasks = await readTasks(fixture.repo, RUN_ID);
    await writeTasks(fixture.repo, RUN_ID, {
      ...tasks,
      tasks: tasks.tasks.map((task) => (task.id === "T2" ? { ...task, ownedPaths: [] } : task)),
    });
    const second = await runWave(fixture.repo);
    expect(second.action).toBe("advanced");
    const verifiedSha = second.verify?.sha;
    expect(verifiedSha).toBeTruthy();

    events = (await readEvents(fixture.repo)).slice(events.length);
    expect(
      events
        .filter((event) => event.kind === "attempt.end")
        .map((event) => [event.taskId, event.attempt, event.outcome])
        .sort()
    ).toEqual([
      ["T1", 1, "passed"],
      ["T2", 2, "passed"],
    ]);
    const check = events.find((event) => event.kind === "verify.check");
    expect(check).toMatchObject({
      checkId: "ok",
      required: true,
      exitCode: 0,
      passed: true,
      failureHash: null,
      gitSha: verifiedSha,
      wave: 0,
    });
    expect(typeof check?.durationMs).toBe("number");
    expect(events.find((event) => event.kind === "redaction" && event.where === "verify.log.ok"))
      .toMatchObject({ count: 1, gitSha: verifiedSha });
    expect(events.find((event) => event.kind === "receipt.written")).toMatchObject({
      sha: verifiedSha,
      passed: true,
      gitSha: verifiedSha,
    });
    expect(events.find((event) => event.kind === "wave.end")).toMatchObject({
      status: "advanced",
      passed: true,
      counts: { completed: 2, failed: 0, blocked: 0, skipped: 0 },
      gitSha: verifiedSha,
    });

    const raw = await readFile(telemetryStreamPath(fixture.repo, RUN_ID, "events"), "utf8");
    expect(raw).not.toContain(SECRET);
  });

  it("records envelope_valid when a worker report matches its changes", async () => {
    const fixture = await setupRun(root, [{ id: "T1", title: "Reports what it changed" }]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeReportHarness(root, {
      T1: fencedReport({
        status: "done",
        summary: "changed the task file",
        changedFiles: ["task-T1.txt"],
      }),
    });

    const result = await runWave(fixture.repo);
    expect(result.action).toBe("advanced");

    const end = (await readEvents(fixture.repo)).find((event) => event.kind === "attempt.end");
    expect(end).toMatchObject({
      taskId: "T1",
      attempt: 1,
      outcome: "passed",
      envelope_valid: true,
    });
    expect(end).not.toHaveProperty("envelopeClaimMismatch");
  });

  it("keeps the attempt outcome and failure hash when the report is missing or invalid", async () => {
    const fixture = await setupRun(root, [
      { id: "T1", title: "No report" },
      { id: "T2", title: "Malformed report" },
    ]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeReportHarness(root, {
      T2: fencedReport({ status: "not-a-status", summary: "malformed" }),
    });

    const result = await runWave(fixture.repo);
    expect(result.action).toBe("advanced");

    const events = await readEvents(fixture.repo);
    const ends = events.filter((event) => event.kind === "attempt.end");
    const endFor = (taskId: string) => ends.find((event) => event.taskId === taskId);
    expect(endFor("T1")).toMatchObject({ outcome: "passed", envelope_valid: false });
    expect(endFor("T2")).toMatchObject({ outcome: "passed", envelope_valid: false });
    for (const end of ends) {
      expect(end).not.toHaveProperty("failureHash");
      expect(end).not.toHaveProperty("envelopeClaimMismatch");
    }
    expect(events.filter((event) => event.kind === "retry")).toHaveLength(0);
  });

  it("keeps a failed attempt's outcome, failure hash and retry when there is no report", async () => {
    const fixture = await setupRun(root, [
      { id: "T1", title: "Fails the owned-path guard", ownedPaths: ["src/**"] },
    ]);

    const result = await runWave(fixture.repo);
    expect(result.action).toBe("failed");

    const events = await readEvents(fixture.repo);
    const end = events.find((event) => event.kind === "attempt.end");
    expect(end).toMatchObject({ taskId: "T1", attempt: 1, outcome: "failed", envelope_valid: false });
    expect(typeof end?.failureHash).toBe("string");
    expect(events.filter((event) => event.kind === "retry")).toEqual([
      expect.objectContaining({
        taskId: "T1",
        attempt: 1,
        failureHash: end?.failureHash,
        nextAttempt: 2,
      }),
    ]);
  });

  it("records envelopeClaimMismatch when a valid report claims the wrong files", async () => {
    const fixture = await setupRun(root, [
      { id: "T1", title: "Claims an extra file" },
      { id: "T2", title: "Forgets its changed file" },
    ]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeReportHarness(root, {
      T1: fencedReport({
        status: "done",
        summary: "claims an extra file",
        changedFiles: ["task-T1.txt", "src/ghost.ts"],
      }),
      T2: fencedReport({ status: "partial", summary: "forgot to list the file", changedFiles: [] }),
    });

    const result = await runWave(fixture.repo);
    expect(result.action).toBe("advanced");

    const ends = (await readEvents(fixture.repo)).filter((event) => event.kind === "attempt.end");
    const endFor = (taskId: string) => ends.find((event) => event.taskId === taskId);
    expect(endFor("T1")).toMatchObject({
      outcome: "passed",
      envelope_valid: true,
      envelopeClaimMismatch: { claimedNotChanged: ["src/ghost.ts"], changedNotClaimed: [] },
    });
    expect(endFor("T2")).toMatchObject({
      outcome: "passed",
      envelope_valid: true,
      envelopeClaimMismatch: { claimedNotChanged: [], changedNotClaimed: ["task-T2.txt"] },
    });
  });

  it("records envelope_valid false when the worker fails to launch", async () => {
    const fixture = await setupRun(root, [{ id: "T1", title: "Never starts" }]);
    process.env.LOOPSYNC_CLAUDE_BIN = join(root, "missing-claude-binary");
    // The builder's pi fallback must fail to launch too, or the attempt would succeed.
    process.env.LOOPSYNC_PI_BIN = join(root, "missing-pi-binary");

    const result = await runWave(fixture.repo);
    expect(result.action).toBe("failed");

    const end = (await readEvents(fixture.repo)).find((event) => event.kind === "attempt.end");
    expect(end).toMatchObject({
      taskId: "T1",
      outcome: "launch_failed",
      envelope_valid: false,
    });
    expect(end).not.toHaveProperty("envelopeClaimMismatch");
  });

  it("records circuit.abort when a task reaches maxWaveRetries", async () => {
    const fixture = await setupRun(
      root,
      [{ id: "T1", title: "Fails", ownedPaths: ["src/**"] }],
      { circuitBreakers: { maxWaveRetries: 1 } }
    );
    const result = await runWave(fixture.repo);
    expect(result.action).toBe("aborted");
    const events = await readEvents(fixture.repo);
    expect(events.filter((event) => event.kind === "retry")).toHaveLength(0);
    expect(events.find((event) => event.kind === "circuit.abort")).toMatchObject({
      taskId: "T1",
      attempt: 1,
      wave: 0,
      reason: "max_retries",
      gitSha: fixture.preWaveSha,
    });
  });

  it("writes no telemetry when telemetry.enabled is false and keeps the wave result", async () => {
    const fixture = await setupRun(root, [{ id: "T1", title: "Passes" }], {
      telemetry: { enabled: false },
    });
    const result = await runWave(fixture.repo);
    expect(result.action).toBe("advanced");
    await flushTelemetry();
    await expect(
      readFile(telemetryStreamPath(fixture.repo, RUN_ID, "events"), "utf8")
    ).rejects.toThrow();
  });
});
