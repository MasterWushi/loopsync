import { chmod, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeWave, waveInputSchema, type WaveDeps } from "../src/actions/wave.js";
import type { Tier1Check } from "../src/adapters/detector.js";
import {
  readRunState,
  readTasks,
  runDirectory,
  tasksJsonSchema,
  writeRunState,
  writeTasks,
  type Task,
} from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "run-ip";
const BRANCH = "feature/in-place";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };

interface Fixture {
  repo: string;
  linked: string;
  preWaveSha: string;
  mainSha: string;
}

async function setupInPlaceRun(
  root: string,
  tasks: Array<Partial<Task> & { id: string; title: string }>,
  tier1: Tier1Check[] = [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }]
): Promise<Fixture> {
  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n");
  await writeFixture(repo, "README.md", "base\n");
  await writeFixture(repo, "loopsync.json", JSON.stringify({ verification: { tier1 } }));
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  const mainSha = (await git(repo, ["rev-parse", "main"])).trim();

  // The user's own linked worktree on a feature branch with one commit of its own.
  const linkedPath = join(root, "linked");
  await git(repo, ["worktree", "add", "-b", BRANCH, linkedPath, "main"]);
  const linked = await realpath(linkedPath);
  await writeFixture(linked, "feature.txt", "user work\n");
  await git(linked, ["add", "-A"]);
  await gitCommit(linked, "user feature commit");
  const preWaveSha = (await git(linked, ["rev-parse", "HEAD"])).trim();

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
    baseSha: preWaveSha,
    worktreePath: linked,
    branch: BRANCH,
    layout: "in-place",
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });
  return { repo, linked, preWaveSha, mainSha };
}

/** Fake harness: writes FAKE_FILE (or task-<id>.txt from the worktree name) and exits. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-harness.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'if [ "${FAKE_MODE:-ok}" = "fail-after-write" ]; then',
      "  printf 'work\\n' > \"$FAKE_FILE\"",
      "  exit 1",
      "fi",
      'if [ -n "${FAKE_FILE:-}" ]; then',
      '  file="$FAKE_FILE"',
      "else",
      "  dir=$(pwd)",
      '  file="task-${dir##*--}.txt"',
      "fi",
      "printf 'work\\n' > \"$file\"",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

async function runWave(repo: string): Promise<Awaited<ReturnType<typeof executeWave>>> {
  return executeWave(
    waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4, dryRun: false }),
    { repoRoot: repo },
    NO_WAIT
  );
}

async function worktreePaths(repo: string): Promise<string[]> {
  const list = await git(repo, ["worktree", "list", "--porcelain"]);
  return list
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

describe("wave in-place layout", () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    root = await makeTempDir("loopsync-wave-in-place-");
    for (const key of ["LOOPSYNC_CLAUDE_BIN", "FAKE_FILE", "FAKE_MODE"]) {
      saved[key] = process.env[key];
    }
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await removeTempDir(root);
  });

  it("runs a single-task wave directly in the linked worktree and commits on its branch", async () => {
    const fixture = await setupInPlaceRun(root, [{ id: "T1", title: "Only task" }]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "task-T1.txt";
    const worktreesBefore = await worktreePaths(fixture.repo);

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
    expect(result.candidate.branch).toBe(BRANCH);
    const head = (await git(fixture.linked, ["rev-parse", "HEAD"])).trim();
    expect(await git(fixture.linked, ["branch", "--show-current"])).toBe(`${BRANCH}\n`);
    expect((await git(fixture.linked, ["rev-parse", "HEAD^"])).trim()).toBe(fixture.preWaveSha);
    expect(await git(fixture.linked, ["show", "--name-only", "--format=", "HEAD"])).toBe(
      "task-T1.txt\n"
    );
    expect(await git(fixture.linked, ["status", "--porcelain"])).toBe("");
    // No worker worktree and no worker branch were created; main did not move.
    expect(await worktreePaths(fixture.repo)).toEqual(worktreesBefore);
    expect(await git(fixture.repo, ["branch", "--list", "loopsync/*"])).toBe("");
    expect((await git(fixture.repo, ["rev-parse", "main"])).trim()).toBe(fixture.mainSha);
    expect(result.plan).toEqual([]);
    expect(result.tasks).toEqual([{ taskId: "T1", status: "completed", commitSha: head }]);
    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.tasks[0]).toMatchObject({ status: "completed", commitSha: head });
    expect((await readRunState(fixture.repo, RUN_ID)).status).toBe("verified");
  });

  it("uses sibling worker worktrees for a two-task wave and integrates onto the branch", async () => {
    const fixture = await setupInPlaceRun(root, [
      { id: "T1", title: "First" },
      { id: "T2", title: "Second" },
    ]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    const worktreesBefore = await worktreePaths(fixture.repo);

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(true);
    expect(result.integrated).toEqual(["T1", "T2"]);
    expect(await git(fixture.linked, ["branch", "--show-current"])).toBe(`${BRANCH}\n`);
    const files = await git(fixture.linked, [
      "diff",
      "--name-only",
      `${fixture.preWaveSha}..HEAD`,
    ]);
    expect(files.trim().split("\n").sort()).toEqual(["task-T1.txt", "task-T2.txt"]);
    expect(
      (await git(fixture.linked, ["rev-list", "--count", `${fixture.preWaveSha}..HEAD`])).trim()
    ).toBe("2");
    // The worker worktrees and branches are gone; the linked worktree stays.
    expect(await worktreePaths(fixture.repo)).toEqual(worktreesBefore);
    expect(await git(fixture.repo, ["branch", "--list", "loopsync/*"])).toBe("");
    expect((await git(fixture.repo, ["rev-parse", "main"])).trim()).toBe(fixture.mainSha);
  });

  it("refuses a dirty linked worktree", async () => {
    const fixture = await setupInPlaceRun(root, [{ id: "T1", title: "Only task" }]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    await writeFixture(fixture.linked, "scratch.txt", "user edit\n");

    await expect(runWave(fixture.repo)).rejects.toThrow(/uncommitted changes/);
    expect(await git(fixture.linked, ["status", "--porcelain"])).toBe("?? scratch.txt\n");
  });

  it("saves failed direct-attempt dirty work without leaving the WIP commit on the branch", async () => {
    const fixture = await setupInPlaceRun(root, [{ id: "T1", title: "Only task" }]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "task-T1.txt";
    process.env.FAKE_MODE = "fail-after-write";

    const first = await runWave(fixture.repo);

    expect(first.passed).toBe(false);
    const ref = `refs/loopsync/${RUN_ID}/T1/a1`;
    expect((await git(fixture.repo, ["rev-parse", "--verify", "--quiet", ref])).trim()).toMatch(
      /^[0-9a-f]{40}$/
    );
    // The failed WIP commit was saved to the ref and removed from the candidate branch.
    expect((await git(fixture.linked, ["rev-parse", "HEAD"])).trim()).toBe(fixture.preWaveSha);
    expect(await git(fixture.linked, ["status", "--porcelain"])).toBe("");
    expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.savedRef).toBe(ref);

    delete process.env.FAKE_MODE;
    const second = await runWave(fixture.repo);

    expect(second.action).toBe("advanced");
    expect((await git(fixture.linked, ["rev-parse", "HEAD^"])).trim()).toBe(fixture.preWaveSha);
    expect(await git(fixture.linked, ["show", "--name-only", "--format=", "HEAD"])).toBe(
      "task-T1.txt\n"
    );
    expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.status).toBe("completed");
  });

  it("rolls a failed single-task wave back to the pre-wave commit only", async () => {
    const fixture = await setupInPlaceRun(root, [
      { id: "T1", title: "Only task", ownedPaths: ["src/**"] },
    ]);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "task-T1.txt";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(false);
    expect(result.tasks[0]?.reason).toMatch(/outside ownedPaths/);
    expect(await git(fixture.linked, ["branch", "--show-current"])).toBe(`${BRANCH}\n`);
    expect((await git(fixture.linked, ["rev-parse", "HEAD"])).trim()).toBe(fixture.preWaveSha);
    expect(await git(fixture.linked, ["status", "--porcelain"])).toBe("");
    expect(await git(fixture.linked, ["log", "--format=%s", "-1"])).toBe("user feature commit\n");
    expect(await git(fixture.repo, ["branch", "--list", "loopsync/*"])).toBe("");
  });

  it("does not reset the branch when HEAD moved past loopsync's own commit", async () => {
    // The Tier 1 check adds a commit loopsync did not make, then fails.
    const fixture = await setupInPlaceRun(
      root,
      [{ id: "T1", title: "Only task" }],
      [
        {
          id: "user-commit",
          cmd: "git -c user.name=u -c user.email=u@u commit --allow-empty -m outside >/dev/null && false",
          timeoutSec: 10,
          required: true,
        },
      ]
    );
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "task-T1.txt";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(false);
    expect(result.warnings.some((warning) => warning.startsWith("Did not roll back"))).toBe(true);
    expect(await git(fixture.linked, ["log", "--format=%s", "-1"])).toBe("outside\n");
    expect(await git(fixture.linked, ["branch", "--show-current"])).toBe(`${BRANCH}\n`);
  });
});
