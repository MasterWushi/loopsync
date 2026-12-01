import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  displayLogPath,
  executionPath,
  findPassingReceipt,
  readReceipt,
  readRunState,
  readTasks,
  receiptPath,
  renderExecutionMd,
  renderReceiptMarkdown,
  runDirectory,
  tasksPath,
  writeExecutionMd,
  writeFileAtomic,
  writeReceipt,
  writeRunState,
  writeTasks,
  type TasksJson,
  type VerificationReceipt,
} from "../src/state/store.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

function makeTasks(): TasksJson {
  return {
    runId: "issue-7",
    specSha256: "deadbeef",
    baseBranch: "main",
    currentWave: 1,
    budget: {
      maxTaskWallClockSec: 900,
      maxRunWallClockSec: 3600,
      maxRunUsd: 15,
    },
    tasks: [
      {
        id: "T1",
        wave: 0,
        title: "Add probe",
        dependsOn: [],
        ownedPaths: ["src/probe.ts"],
        context: ["src/probe.ts:1-20 addProbe — entry to extend"],
        status: "completed",
        attempts: 1,
        failureHashes: [],
        commitSha: "abc1234",
      },
      {
        id: "T2",
        wave: 1,
        title: "Add verify",
        dependsOn: ["T1"],
        ownedPaths: ["src/verify.ts"],
        status: "pending",
        attempts: 0,
        failureHashes: [],
        commitSha: null,
      },
    ],
  };
}

function makeReceipt(sha: string, passed: boolean): VerificationReceipt {
  return {
    sha,
    runId: "issue-7",
    createdAt: "2026-11-29T00:00:00.000Z",
    passed,
    drift: { status: "clean", targetRef: "origin/main", conflictedFiles: [] },
    tier1: [
      {
        id: "typecheck",
        cmd: "npm run typecheck",
        exitCode: passed ? 0 : 1,
        passed,
        durationMs: 12.5,
        truncated: false,
        excerpt: "ok",
        fullLogPath: "/tmp/typecheck.log",
      },
    ],
  };
}

describe("state store", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-state-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("writes and reads tasks.json atomically", async () => {
    const path = await writeTasks(dir, "issue-7", makeTasks());
    expect(path).toBe(join(runDirectory(dir, "issue-7"), "tasks.json"));
    const tasks = await readTasks(dir, "issue-7");
    expect(tasks.tasks).toHaveLength(2);
    expect(tasks.tasks[0]?.status).toBe("completed");

    const entries = await readdir(runDirectory(dir, "issue-7"));
    expect(entries.some((entry) => entry.endsWith(".tmp"))).toBe(false);
  });

  it("fills defaults when reading a minimal tasks.json", async () => {
    await writeFileAtomic(
      tasksPath(dir, "issue-7"),
      JSON.stringify({ runId: "issue-7", tasks: [{ id: "T1", title: "Only title" }] })
    );
    const tasks = await readTasks(dir, "issue-7");
    expect(tasks.baseBranch).toBe("main");
    expect(tasks.specSha256).toBe("");
    expect(tasks.budget.maxRunUsd).toBe(15);
    expect(tasks.tasks[0]).toMatchObject({
      wave: 0,
      status: "pending",
      dependsOn: [],
      ownedPaths: [],
      attempts: 0,
      failureHashes: [],
      commitSha: null,
    });
  });

  it("strips a retired budget key from an old tasks.json", async () => {
    await writeFileAtomic(
      tasksPath(dir, "issue-7"),
      JSON.stringify({
        runId: "issue-7",
        budget: { maxTurnsPerTask: 25, maxRunUsd: 3 },
        tasks: [{ id: "T1", title: "Old" }],
      })
    );
    const tasks = await readTasks(dir, "issue-7");
    expect(tasks.budget).toEqual({
      maxTaskWallClockSec: 900,
      maxRunWallClockSec: 3600,
      maxRunUsd: 3,
    });
    expect(tasks.budget).not.toHaveProperty("maxTurnsPerTask");
  });

  it("writes and reads run state", async () => {
    await writeRunState(dir, "issue-7", {
      runId: "issue-7",
      issueNumber: 7,
      baseBranch: "main",
      baseSha: "abc1234",
      worktreePath: "/tmp/worktree",
      status: "initialized",
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
      currentWave: 0,
    });
    const state = await readRunState(dir, "issue-7");
    expect(state.issueNumber).toBe(7);
    expect(state.status).toBe("initialized");
  });

  it("renders EXECUTION.md from tasks.json", async () => {
    const tasks = makeTasks();
    const markdown = renderExecutionMd(tasks);
    expect(markdown).toContain("# EXECUTION — issue-7");
    expect(markdown).toContain("## Wave 0");
    expect(markdown).toContain("## Wave 1");
    expect(markdown).toContain("Add probe");
    expect(markdown).toContain("src/probe.ts:1-20 addProbe — entry to extend");
    expect(markdown).toContain("1/2 tasks completed");

    const path = await writeExecutionMd(dir, "issue-7", tasks);
    expect(path).toBe(executionPath(dir, "issue-7"));
    expect(await readFile(path, "utf8")).toBe(markdown);
  });

  it("writes receipts under receipts/<sha>.json and redacts secrets", async () => {
    const receipt = makeReceipt("abcdef012345", true);
    receipt.tier1[0]!.cmd = `deploy --token ghp_${"Q".repeat(24)}`;
    const path = await writeReceipt(dir, "issue-7", receipt);
    expect(path).toBe(receiptPath(dir, "issue-7", "abcdef012345"));
    expect(path.endsWith(".json")).toBe(true);

    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain("ghp_");
    expect(raw).toContain("[REDACTED:github-token]");
    expect(() => JSON.parse(raw)).not.toThrow();

    const read = await readReceipt(dir, "issue-7", "abcdef012345");
    expect(read?.passed).toBe(true);
  });

  it("returns null for a missing receipt", async () => {
    expect(await readReceipt(dir, "issue-7", "missing")).toBeNull();
  });

  it("finds only passing receipts for a SHA", async () => {
    await writeReceipt(dir, "issue-7", makeReceipt("failing1", false));
    expect(await findPassingReceipt(dir, "failing1")).toBeNull();

    await writeReceipt(dir, "issue-7", makeReceipt("passing1", true));
    const found = await findPassingReceipt(dir, "passing1");
    expect(found?.sha).toBe("passing1");
    expect(await findPassingReceipt(dir, "passing1", "issue-7")).not.toBeNull();
    expect(await findPassingReceipt(dir, "passing1", "other-run")).toBeNull();
  });

  it("renders a verification receipt table", () => {
    const markdown = renderReceiptMarkdown(makeReceipt("abcdef012345", true));
    expect(markdown).toContain("| Commit | `abcdef012345` |");
    expect(markdown).toContain("| Overall | PASS |");
    expect(markdown).toContain("| typecheck | `npm run typecheck` | 0 | pass |");
    expect(markdown).toContain("Drift | clean");
  });

  it("renders the tier 2 section only when the receipt has tier 2 data", () => {
    const receipt = makeReceipt("abcdef012345", true);
    receipt.tier2 = {
      status: "failed",
      reason: "console errors",
      readyUrl: "http://localhost:3000/",
      durationMs: 42,
      artifacts: [],
      anomalies: [
        { severity: "error", source: "console", message: "boom | pipe" },
      ],
    };
    const markdown = renderReceiptMarkdown(receipt);
    expect(markdown).toContain("### Tier 2 — runtime/visual");
    expect(markdown).toContain("Status: failed (console errors)");
    expect(markdown).toContain("Artifacts: 0");
    expect(markdown).toContain("| error | console | boom \\| pipe |");

    expect(renderReceiptMarkdown(makeReceipt("abcdef012345", true))).not.toContain("### Tier 2");
  });

  it("never puts absolute local log paths in the receipt markdown", () => {
    expect(displayLogPath("/home/u/proj/.loopsync/runs/r/logs/test-1.log")).toBe(
      ".loopsync/runs/r/logs/test-1.log"
    );
    expect(displayLogPath("/tmp/typecheck.log")).toBe("typecheck.log");
    const markdown = renderReceiptMarkdown(makeReceipt("abcdef012345", true));
    expect(markdown).not.toContain("/tmp/");
  });
});
