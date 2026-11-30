import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LandGateError, landAction } from "../src/actions/land.js";
import { startAction } from "../src/actions/start.js";
import { verifyAction } from "../src/actions/verify.js";
import {
  readRunState,
  readTasks,
  runDirectory,
  tasksPath,
  writeRunState,
  writeTasks,
  type TasksJson,
} from "../src/state/store.js";

type TaskStatus = TasksJson["tasks"][number]["status"];
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const REVIEW = { passed: true, reviewer: "alice", summary: "Looks good" };

interface Fixture {
  repo: string;
  runId: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
}

async function commitWork(
  worktreePath: string,
  file: string,
  content: string,
  message = "run work"
): Promise<string> {
  await writeFixture(worktreePath, file, content);
  await git(worktreePath, ["add", "-A"]);
  await gitCommit(worktreePath, message);
  return (await git(worktreePath, ["rev-parse", "HEAD"])).trim();
}

describe("land", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-land-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  async function setTaskStatuses(
    repo: string,
    runId: string,
    statuses: Record<string, TaskStatus>
  ): Promise<void> {
    const tasks = await readTasks(repo, runId);
    const ids = new Set(Object.keys(statuses));
    const kept = tasks.tasks.filter((task) => ids.has(task.id));
    const template = tasks.tasks[0]!;
    await writeTasks(repo, runId, {
      ...tasks,
      tasks: Object.entries(statuses).map(([id, status]) => ({
        ...(kept.find((task) => task.id === id) ?? { ...template, id, title: `Task ${id}` }),
        status,
      })),
    });
  }

  async function setupRun(
    guards?: Record<string, unknown>,
    options: {
      base?: "sha";
      tasks?: Record<string, TaskStatus>;
      tier1?: Array<Record<string, unknown>>;
    } = {}
  ): Promise<Fixture> {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "loopsync-test"]);
    await git(repo, ["config", "user.email", "loopsync@example.test"]);
    await writeFixture(repo, "README.md", "base\n");
    await writeFixture(
      repo,
      "loopsync.json",
      JSON.stringify({
        ...(guards ? { guards } : {}),
        verification: {
          tier1: options.tier1 ?? [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
        },
      })
    );
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const headSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const started = await startAction.handler(
      { prompt: "Land me", title: "Land me", ...(options.base === "sha" ? { base: headSha } : {}) },
      { repoRoot: repo }
    );
    await setTaskStatuses(repo, started.runId, options.tasks ?? { T1: "completed" });
    return {
      repo,
      runId: started.runId,
      worktreePath: started.worktreePath,
      branch: started.branch,
      baseSha: started.baseSha,
    };
  }

  function quickTier1(): Array<Record<string, unknown>> {
    const log = join(dir, "full-runs.log");
    const failFlag = join(dir, "fail-full");
    return [
      {
        id: "unit",
        cmd: `echo full >> '${log}' && test ! -e '${failFlag}'`,
        quick: "true {changedFiles}",
        retries: 0,
        timeoutSec: 10,
        required: true,
      },
    ];
  }

  async function fullRunCount(): Promise<number> {
    try {
      return (await readFile(join(dir, "full-runs.log"), "utf8")).split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  }

  it("runs a full verify before landing when the HEAD receipt has quick checks", async () => {
    const { repo, runId, worktreePath } = await setupRun(undefined, { tier1: quickTier1() });
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    const quick = await verifyAction.handler({ runId, mode: "quick" }, { repoRoot: repo });
    expect(quick.passed).toBe(true);
    expect(quick.tier1[0]).toMatchObject({ mode: "quick", changedFileCount: 1 });
    expect(await fullRunCount()).toBe(0);

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(await fullRunCount()).toBe(1);
    expect(result).toMatchObject({ landedSha: runSha, rebased: false });
    expect(result.verify).toMatchObject({ passed: true, sha: runSha });
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(runSha);
  });

  it("lands nothing when the full verify after a quick receipt fails", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun(undefined, {
      tier1: quickTier1(),
    });
    await commitWork(worktreePath, "feature.txt", "feature\n");
    const quick = await verifyAction.handler({ runId, mode: "quick" }, { repoRoot: repo });
    expect(quick.passed).toBe(true);
    await writeFile(join(dir, "fail-full"), "1\n");

    await expect(
      landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })
    ).rejects.toThrow(/Full verification failed.*nothing was landed/);
    expect(await fullRunCount()).toBe(1);
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(baseSha);
    expect((await readRunState(repo, runId)).status).not.toBe("landed");
  });

  it("fast-forwards the base branch checked out in the main checkout", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result).toMatchObject({
      runId,
      target: "main",
      landedSha: runSha,
      rebased: false,
    });
    expect(result.verify).toBeUndefined();
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(runSha);
    expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
    expect(result.cleaned).toContain(worktreePath);
    await expect(access(worktreePath)).rejects.toThrow();
    await expect(
      git(repo, ["rev-parse", "--verify", "refs/heads/loopsync/task-land-me"])
    ).rejects.toThrow();

    const state = await readRunState(repo, runId);
    expect(state.status).toBe("landed");
    expect(state.landedSha).toBe(runSha);
    expect(state.landedAt).toBeTruthy();
    expect(state.review).toEqual({ reviewer: "alice", summary: "Looks good" });
    expect(await readFile(join(runDirectory(repo, runId), "state.json"), "utf8")).toContain(
      '"status": "landed"'
    );
  });

  it("records telemetry outcomes, a land event, and a run snapshot", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    const telemetryDir = join(repo, ".loopsync", "telemetry", runId);
    const outcomes = (await readFile(join(telemetryDir, "outcomes.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(outcomes.find((record) => record.kind === "review")).toMatchObject({
      schema: 1,
      runId,
      gitSha: runSha,
      passed: true,
      reviewer: "alice",
      summary: "Looks good",
    });
    expect(outcomes.find((record) => record.kind === "land")).toMatchObject({
      landedSha: runSha,
      baseBranch: "main",
    });
    const events = (await readFile(join(telemetryDir, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((record) => record.kind === "land")).toMatchObject({
      landedSha: runSha,
      baseBranch: "main",
    });

    const snapshot = join(telemetryDir, "snapshot");
    expect(await readFile(join(snapshot, "state.json"), "utf8")).toContain('"status": "landed"');
    await access(join(snapshot, "SPEC.md"));
    await access(join(snapshot, "tasks.json"));
    await access(join(snapshot, "receipts", `${runSha}.json`));
  });

  it("labels the Tier 3 eval log as a human pass after landing", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    const evalLog = await writeFixture(
      repo,
      ".loopsync/judge-eval.jsonl",
      `${JSON.stringify({
        timestamp: "2026-01-01T00:00:00.000Z",
        runId,
        commitSha: runSha,
        mode: "shadow",
        model: "judge-small",
        judgeVerdict: "pass",
        confidence: 0.9,
        latencyMs: 100,
        estimatedCostUsd: 0.001,
        tier1Outcome: "pass",
        ciOutcome: null,
        humanPrOutcome: null,
      })}\n`
    );

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.warnings).toBeUndefined();
    expect(JSON.parse((await readFile(evalLog, "utf8")).trim())).toMatchObject({
      runId,
      commitSha: runSha,
      humanPrOutcome: "pass",
      ciOutcome: null,
    });
  });

  it("updates an unchecked-out base branch with a compare-and-swap", async () => {
    const { repo, runId, worktreePath, branch, baseSha } = await setupRun();
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await git(repo, ["checkout", "-b", "other"]);

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.rebased).toBe(false);
    expect(result.landedSha).toBe(runSha);
    expect((await git(repo, ["rev-parse", "refs/heads/main"])).trim()).toBe(runSha);
    expect((await git(repo, ["rev-parse", "refs/heads/other"])).trim()).toBe(baseSha);
    await expect(access(join(repo, "feature.txt"))).rejects.toThrow();
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).rejects.toThrow();
  });

  it("rebases onto a moved base and re-verifies before landing", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "run.txt", "run\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await writeFixture(repo, "main.txt", "main\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "main moves on");

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.rebased).toBe(true);
    expect(result.verify?.passed).toBe(true);
    expect(result.landedSha).not.toBe(runSha);
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(result.landedSha);
    expect(await readFile(join(repo, "main.txt"), "utf8")).toBe("main\n");
    expect(await readFile(join(repo, "run.txt"), "utf8")).toBe("run\n");
    expect((await readRunState(repo, runId)).status).toBe("landed");
  });

  it("guards only the run's own changes after rebasing onto a moved base", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun({ maxDiffFiles: 2 });
    await commitWork(worktreePath, "run.txt", "run\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    for (let index = 0; index < 5; index += 1) {
      await writeFixture(repo, `other/file-${index}.txt`, `other ${index}\n`);
    }
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "another run lands on main");
    const movedMain = (await git(repo, ["rev-parse", "main"])).trim();

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.rebased).toBe(true);
    expect(result.verify?.passed).toBe(true);
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(result.landedSha);
    expect((await git(repo, ["rev-parse", `${result.landedSha}~1`])).trim()).toBe(movedMain);
    expect(await readFile(join(repo, "run.txt"), "utf8")).toBe("run\n");
    const state = await readRunState(repo, runId);
    expect(state.status).toBe("landed");
    expect(state.baseSha).toBe(movedMain);
    expect(state.baseSha).not.toBe(baseSha);
  });

  it("aborts a conflicting rebase and lands nothing", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "README.md", "run\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await writeFixture(repo, "README.md", "main\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "main changes the same file");
    const mainSha = (await git(repo, ["rev-parse", "main"])).trim();

    await expect(landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })).rejects.toThrow(
      /conflict/i
    );

    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(mainSha);
    expect((await git(worktreePath, ["rev-parse", "HEAD"])).trim()).toBe(runSha);
    expect((await git(worktreePath, ["status", "--porcelain"])).trim()).toBe("");
    expect((await readRunState(repo, runId)).status).not.toBe("landed");
  });

  it("keeps the worktree and branch with keep", async () => {
    const { repo, runId, worktreePath, branch } = await setupRun();
    await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const result = await landAction.handler(
      { runId, review: REVIEW, keep: true },
      { repoRoot: repo }
    );

    expect(result.cleaned).toEqual([]);
    await access(worktreePath);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).resolves.toMatch(
      /^[0-9a-f]{40}/
    );
  });

  it("deletes the run's saved worker refs, also with keep", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await git(repo, ["update-ref", `refs/loopsync/${runId}/T1/a1`, "HEAD"]);
    await git(repo, ["update-ref", "refs/loopsync/other-run/T1/a1", "HEAD"]);

    const result = await landAction.handler(
      { runId, review: REVIEW, keep: true },
      { repoRoot: repo }
    );

    expect(result.cleaned).toEqual([`saved worker refs refs/loopsync/${runId}/* (1)`]);
    const refs = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/loopsync/"]);
    expect(refs.trim()).toBe("refs/loopsync/other-run/T1/a1");
  });

  it("refuses when another worktree has the base branch checked out", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun();
    await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await git(repo, ["checkout", "-b", "elsewhere"]);
    const other = join(dir, "other-worktree");
    await git(repo, ["worktree", "add", other, "main"]);

    await expect(landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })).rejects.toThrow(
      /another worktree/
    );

    expect((await git(repo, ["rev-parse", "refs/heads/main"])).trim()).toBe(baseSha);
  });

  it("rejects a review that did not pass", async () => {
    const { repo, runId } = await setupRun();

    await expect(
      landAction.handler({ runId, review: { ...REVIEW, passed: false } }, { repoRoot: repo })
    ).rejects.toThrow("land needs a passing independent review");
  });

  it("requires a passing receipt for the worktree HEAD", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    await commitWork(worktreePath, "feature.txt", "feature\n");

    await expect(landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })).rejects.toThrow(
      /No passing verification receipt/
    );
    await access(worktreePath);
  });

  it("fails safely when the main checkout has overlapping local changes", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun();
    await commitWork(worktreePath, "README.md", "run\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await writeFile(join(repo, "README.md"), "local edit\n", "utf8");

    await expect(landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })).rejects.toThrow(
      /main checkout/
    );

    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(baseSha);
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("local edit\n");
    expect((await readRunState(repo, runId)).status).not.toBe("landed");
  });

  it("rejects a run with failed, blocked, pending, or in_progress tasks", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun(undefined, {
      tasks: {
        T1: "completed",
        T2: "failed",
        T3: "blocked",
        T4: "pending",
        T5: "in_progress",
        T6: "skipped",
      },
    });
    await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const error = await landAction
      .handler({ runId, review: REVIEW }, { repoRoot: repo })
      .then(() => null, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(LandGateError);
    const message = (error as Error).message;
    expect(message).toContain("T2 (failed)");
    expect(message).toContain("T3 (blocked)");
    expect(message).toContain("T4 (pending)");
    expect(message).toContain("T5 (in_progress)");
    expect(message).not.toContain("T1");
    expect(message).not.toContain("T6");
    expect(message).toContain("allowIncompleteTasks");
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(baseSha);
    expect((await readRunState(repo, runId)).status).not.toBe("landed");
  });

  it("lands incomplete tasks with allowIncompleteTasks and records it in telemetry", async () => {
    const { repo, runId, worktreePath } = await setupRun(undefined, {
      tasks: { T1: "completed", T2: "failed" },
    });
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const result = await landAction.handler(
      { runId, review: REVIEW, allowIncompleteTasks: true },
      { repoRoot: repo }
    );

    expect(result.landedSha).toBe(runSha);
    const events = (
      await readFile(join(repo, ".loopsync", "telemetry", runId, "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((record) => record.kind === "land")).toMatchObject({
      allowIncompleteTasks: true,
      incompleteTasks: ["T2"],
    });
  });

  it("lands when tasks.json is missing", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    await rm(tasksPath(repo, runId));

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.landedSha).toBe(runSha);
  });

  it("starts from a SHA base with a branch name and lands into that branch", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun(undefined, { base: "sha" });
    const stateJson = JSON.parse(
      await readFile(join(runDirectory(repo, runId), "state.json"), "utf8")
    ) as Record<string, unknown>;
    expect(stateJson.baseBranch).toBe("main");
    expect(stateJson.baseRef).toBe(baseSha);
    // baseRef is part of the schema, so later state writes keep it.
    const parsedState = await readRunState(repo, runId);
    expect(parsedState.baseRef).toBe(baseSha);
    await writeRunState(repo, runId, { ...parsedState, status: "running" });
    expect((await readRunState(repo, runId)).baseRef).toBe(baseSha);
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.target).toBe("main");
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(runSha);
  });

  it("lands an old run whose state stores a SHA as baseBranch", async () => {
    const { repo, runId, worktreePath, baseSha } = await setupRun();
    const state = await readRunState(repo, runId);
    await writeRunState(repo, runId, { ...state, baseBranch: baseSha });
    const runSha = await commitWork(worktreePath, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result.target).toBe("main");
    expect((await git(repo, ["rev-parse", "main"])).trim()).toBe(runSha);
    await expect(git(repo, ["rev-parse", "--verify", "refs/heads/loopsync/task-land-me"])).rejects.toThrow();
  });

  it("fails start with a clear error when no local branch contains the SHA", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "loopsync-test"]);
    await git(repo, ["config", "user.email", "loopsync@example.test"]);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["checkout", "-b", "side"]);
    await writeFixture(repo, "side.txt", "side\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "side");
    const sideSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await git(repo, ["checkout", "main"]);
    await git(repo, ["branch", "-D", "side"]);

    await expect(
      startAction.handler({ prompt: "Orphan", title: "Orphan", base: sideSha }, { repoRoot: repo })
    ).rejects.toThrow(/no local branch contains it/);
  });
});
