import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanAction } from "../src/actions/clean.js";
import { LandGateError, landAction } from "../src/actions/land.js";
import { startAction } from "../src/actions/start.js";
import { verifyAction } from "../src/actions/verify.js";
import { createRefNoOverwrite, runRefPrefix, workerRefName } from "../src/git/worktree.js";
import { readRunState, readTasks, runDirectory, writeTasks } from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const REVIEW = { passed: true, reviewer: "alice", summary: "Looks good" };
const BRANCH = "feature/in-place";

interface Fixture {
  repo: string;
  linked: string;
  runId: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function rev(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, ["rev-parse", ref])).trim();
}

async function commitWork(cwd: string, file: string, content: string): Promise<string> {
  await writeFixture(cwd, file, content);
  await git(cwd, ["add", "-A"]);
  await gitCommit(cwd, `work ${file}`);
  return rev(cwd, "HEAD");
}

describe("land and clean for in-place runs", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-in-place-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  async function setup(): Promise<Fixture> {
    const repoPath = join(dir, "repo");
    await initRepo(repoPath);
    await writeFixture(repoPath, "README.md", "base\n");
    await writeFixture(
      repoPath,
      "loopsync.json",
      JSON.stringify({
        verification: { tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }] },
      })
    );
    await git(repoPath, ["add", "-A"]);
    await gitCommit(repoPath, "base");
    const linkedPath = join(dir, "linked");
    await git(repoPath, ["worktree", "add", "-b", BRANCH, linkedPath, "main"]);
    const repo = await realpath(repoPath);
    const linked = await realpath(linkedPath);
    const started = await startAction.handler(
      { prompt: "In place", title: "In place", layout: "in-place" },
      { repoRoot: repo, cwd: linked }
    );
    expect(started.layout).toBe("in-place");
    const tasks = await readTasks(repo, started.runId);
    await writeTasks(repo, started.runId, {
      ...tasks,
      tasks: tasks.tasks.map((task) => ({ ...task, status: "completed" as const })),
    });
    return { repo, linked, runId: started.runId };
  }

  it("lands on the linked branch without moving the base branch", async () => {
    const { repo, linked, runId } = await setup();
    const mainBefore = await rev(repo, "refs/heads/main");
    const head = await commitWork(linked, "feature.txt", "feature\n");
    const verified = await verifyAction.handler({ runId }, { repoRoot: repo });
    expect(verified.passed).toBe(true);

    const result = await landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });

    expect(result).toMatchObject({
      runId,
      target: BRANCH,
      landedSha: head,
      rebased: false,
      layout: "in-place",
    });
    expect(await rev(repo, "refs/heads/main")).toBe(mainBefore);
    expect(await exists(linked)).toBe(true);
    expect(await rev(repo, `refs/heads/${BRANCH}`)).toBe(head);
    expect((await git(linked, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(BRANCH);
    expect(result.cleaned).not.toContain(linked);

    const state = await readRunState(repo, runId);
    expect(state.status).toBe("landed");
    expect(state.landedSha).toBe(head);
    expect(state.review).toEqual({ reviewer: "alice", summary: "Looks good" });
  });

  it("refuses to land an in-place run without a passing receipt for HEAD", async () => {
    const { repo, linked, runId } = await setup();
    const mainBefore = await rev(repo, "refs/heads/main");
    await commitWork(linked, "feature.txt", "feature\n");
    await verifyAction.handler({ runId }, { repoRoot: repo });
    // A new commit after verify has no receipt.
    const head = await commitWork(linked, "more.txt", "more\n");

    const landing = landAction.handler({ runId, review: REVIEW }, { repoRoot: repo });
    await expect(landing).rejects.toBeInstanceOf(LandGateError);
    await expect(
      landAction.handler({ runId, review: REVIEW }, { repoRoot: repo })
    ).rejects.toThrow(/No passing verification receipt/);

    expect((await readRunState(repo, runId)).status).not.toBe("landed");
    expect(await rev(repo, "refs/heads/main")).toBe(mainBefore);
    expect(await rev(repo, `refs/heads/${BRANCH}`)).toBe(head);
  });

  it("refuses to land an in-place run without a passing review", async () => {
    const { repo, runId } = await setup();
    await expect(
      landAction.handler(
        { runId, review: { ...REVIEW, passed: false } },
        { repoRoot: repo }
      )
    ).rejects.toThrow(/passing independent review/);
  });

  it("clean keeps the linked worktree, its branch, and its commits", async () => {
    const { repo, linked, runId } = await setup();
    const head = await commitWork(linked, "feature.txt", "feature\n");

    // A leftover worker worktree and a saved worker ref from an interrupted wave.
    const workerName = `${runId}--T2`;
    const workerPath = join(repo, ".loopsync", "worktrees", workerName);
    await git(repo, ["worktree", "add", "-b", `loopsync/${workerName}`, workerPath, head]);
    await createRefNoOverwrite(repo, workerRefName(runId, "T2", 1), head);

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(await exists(linked)).toBe(true);
    expect(await rev(repo, `refs/heads/${BRANCH}`)).toBe(head);
    expect((await git(linked, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(BRANCH);
    expect(await exists(join(linked, "feature.txt"))).toBe(true);

    expect(await exists(workerPath)).toBe(false);
    expect(result.removed).toContain(workerPath);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/loopsync/${workerName}`])).rejects.toThrow();
    expect(
      (await git(repo, ["for-each-ref", "--format=%(refname)", runRefPrefix(runId)])).trim()
    ).toBe("");
    expect(await exists(runDirectory(repo, runId))).toBe(false);
  });
});
