import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanAction } from "../src/actions/clean.js";
import { startAction } from "../src/actions/start.js";
import { removeWorktree } from "../src/git/worktree.js";
import {
  readRunState,
  runDirectory,
  statePath,
  writeRunState,
} from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

interface Fixture {
  repo: string;
  runId: string;
  worktreePath: string;
  branch: string;
}

describe("clean", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-clean-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  async function setupRun(): Promise<Fixture> {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "loopsync-test"]);
    await git(repo, ["config", "user.email", "loopsync@example.test"]);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const started = await startAction.handler(
      { prompt: "Clean me", title: "Clean me" },
      { repoRoot: repo }
    );
    return {
      repo,
      runId: started.runId,
      worktreePath: started.worktreePath,
      branch: started.branch,
    };
  }

  it("removes the worktree, run directory, and merged branch", async () => {
    const { repo, runId, worktreePath, branch } = await setupRun();

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.runId).toBe(runId);
    expect(result.removed).toContain(worktreePath);
    expect(result.removed).toContain(`branch ${branch}`);
    expect(result.removed).toContain(runDirectory(repo, runId));
    await expect(access(worktreePath)).rejects.toThrow();
    await expect(readRunState(repo, runId)).rejects.toThrow();
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).rejects.toThrow();
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
  });

  it("deletes the run's saved worker refs and keeps other runs' refs", async () => {
    const { repo, runId } = await setupRun();
    await git(repo, ["update-ref", `refs/loopsync/${runId}/T1/a1`, "HEAD"]);
    await git(repo, ["update-ref", `refs/loopsync/${runId}/T2/a2`, "HEAD"]);
    await git(repo, ["update-ref", `refs/loopsync/${runId}-2/T1/a1`, "HEAD"]);

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.removed).toContain(`saved worker refs refs/loopsync/${runId}/* (2)`);
    const refs = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/loopsync/"]);
    expect(refs.trim()).toBe(`refs/loopsync/${runId}-2/T1/a1`);
  });

  it("snapshots run state to telemetry and never deletes the telemetry directory", async () => {
    const { repo, runId } = await setupRun();
    const runDir = runDirectory(repo, runId);
    await writeFixture(runDir, "receipts/abc.json", '{"passed":false}\n');
    await writeFixture(runDir, "logs/verify.log", "boom\n");
    const telemetryDir = join(repo, ".loopsync", "telemetry", runId);
    await writeFixture(telemetryDir, "events.jsonl", '{"kind":"earlier"}\n');

    await cleanAction.handler({ runId }, { repoRoot: repo });

    await expect(access(runDir)).rejects.toThrow();
    const snapshot = join(telemetryDir, "snapshot");
    expect(await readFile(join(snapshot, "SPEC.md"), "utf8")).toContain("Clean me");
    await access(join(snapshot, "tasks.json"));
    expect(JSON.parse(await readFile(join(snapshot, "state.json"), "utf8"))).toMatchObject({
      runId,
    });
    expect(await readFile(join(snapshot, "receipts", "abc.json"), "utf8")).toContain("passed");
    expect(await readFile(join(snapshot, "logs", "verify.log"), "utf8")).toBe("boom\n");
    const events = (await readFile(join(telemetryDir, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events[0]).toEqual({ kind: "earlier" });
    expect(events.find((record) => record.kind === "clean")).toMatchObject({
      schema: 1,
      runId,
      force: false,
    });
  });

  it("refuses a dirty worktree without force, then removes it with force", async () => {
    const { repo, runId, worktreePath } = await setupRun();
    await writeFixture(worktreePath, "dirty.txt", "dirty\n");

    await expect(cleanAction.handler({ runId }, { repoRoot: repo })).rejects.toThrow(
      /uncommitted changes/
    );
    await access(worktreePath);
    await access(statePath(repo, runId));

    const forced = await cleanAction.handler({ runId, force: true }, { repoRoot: repo });
    expect(forced.removed).toContain(worktreePath);
    await expect(access(worktreePath)).rejects.toThrow();
  });

  it("keeps an unmerged branch, then deletes it with force", async () => {
    const { repo, runId, worktreePath, branch } = await setupRun();
    await writeFixture(worktreePath, "work.txt", "work\n");
    await git(worktreePath, ["add", "-A"]);
    await gitCommit(worktreePath, "unmerged work");

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });
    expect(result.kept.join("\n")).toContain(`Branch ${branch} is not merged into main`);
    expect(result.removed).toContain(worktreePath);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).resolves.toMatch(
      /^[0-9a-f]{40}/
    );

    // The run directory is gone now, so a forced second pass infers the branch from runId.
    const forced = await cleanAction.handler({ runId, force: true }, { repoRoot: repo });
    expect(forced.warnings.join("\n")).toContain("Run state");
    expect(forced.removed).toContain(`branch ${branch}`);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).rejects.toThrow();
  });

  it("tolerates an already-removed worktree", async () => {
    const { repo, runId, worktreePath, branch } = await setupRun();
    await removeWorktree(repo, worktreePath, true);

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.warnings.join("\n")).toContain("already removed");
    expect(result.removed).toContain(`branch ${branch}`);
    expect(result.removed).toContain(runDirectory(repo, runId));
  });

  it("removes the worktree but keeps the branch when state is missing", async () => {
    const { repo, runId, worktreePath, branch } = await setupRun();
    await rm(statePath(repo, runId));

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.warnings.join("\n")).toContain("Run state");
    expect(result.removed).toContain(worktreePath);
    expect(result.kept.join("\n")).toContain("no base branch");
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).resolves.toMatch(
      /^[0-9a-f]{40}/
    );
  });

  it("refuses a worktree path outside .loopsync/", async () => {
    const { repo, runId } = await setupRun();
    const state = await readRunState(repo, runId);
    await writeRunState(repo, runId, { ...state, worktreePath: repo });

    await expect(cleanAction.handler({ runId }, { repoRoot: repo })).rejects.toThrow(
      /Refusing to remove worktree/
    );
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
    expect((await readRunState(repo, runId)).status).toBe("initialized");
  });

  async function setupShaRun(): Promise<Fixture & { baseSha: string }> {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "loopsync-test"]);
    await git(repo, ["config", "user.email", "loopsync@example.test"]);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const started = await startAction.handler(
      { prompt: "Clean sha", title: "Clean sha", base: baseSha },
      { repoRoot: repo }
    );
    await writeFixture(started.worktreePath, "feature.txt", "feature\n");
    await git(started.worktreePath, ["add", "-A"]);
    await gitCommit(started.worktreePath, "run work");
    await git(repo, ["merge", "--ff-only", started.branch]);
    return {
      repo,
      runId: started.runId,
      worktreePath: started.worktreePath,
      branch: started.branch,
      baseSha,
    };
  }

  it("cleans a merged run started from a SHA as merged", async () => {
    const { repo, runId, branch } = await setupShaRun();
    expect((await readRunState(repo, runId)).baseBranch).toBe("main");

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.removed).toContain(`branch ${branch}`);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).rejects.toThrow();
  });

  it("resolves an old run's SHA baseBranch and cleans the merged branch", async () => {
    const { repo, runId, branch, baseSha } = await setupShaRun();
    const state = await readRunState(repo, runId);
    await writeRunState(repo, runId, { ...state, baseBranch: baseSha });

    const result = await cleanAction.handler({ runId }, { repoRoot: repo });

    expect(result.removed).toContain(`branch ${branch}`);
    await expect(git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).rejects.toThrow();
  });
});
