import { chmod, writeFile } from "node:fs/promises";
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
} from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "run1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };

/**
 * Fake Claude harness that leaves a tracked file modified and exits non-zero with the
 * `error_max_turns` result Claude Code writes when a worker runs out of turns.
 */
async function writeMaxTurnsHarness(root: string): Promise<string> {
  const path = join(root, "fake-claude-max-turns.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      "printf 'worker edit\\n' >> README.md",
      `printf '%s\\n' '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"Reached maximum number of turns"}'`,
      "exit 1",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

interface Fixture {
  repo: string;
  candidatePath: string;
  preWaveSha: string;
}

async function setupRun(root: string): Promise<Fixture> {
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);

  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n\nTest instructions.\n");
  await writeFixture(repo, "README.md", "base\n");
  await writeFixture(
    repo,
    "loopsync.json",
    JSON.stringify({
      verification: { tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }] },
    })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const candidate = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  await writeFixture(runDirectory(repo, RUN_ID), "SPEC.md", "# SPEC\n\nPinned contract.\n");
  await writeTasks(
    repo,
    RUN_ID,
    tasksJsonSchema.parse({
      runId: RUN_ID,
      specSha256: "0".repeat(64),
      baseBranch: "main",
      currentWave: 0,
      tasks: [
        {
          id: "T1",
          title: "Runs out of turns",
          wave: 0,
          dependsOn: [],
          ownedPaths: [],
          status: "pending",
          attempts: 0,
          failureHashes: [],
          commitSha: null,
        },
      ],
    })
  );
  const now = new Date().toISOString();
  await writeRunState(repo, RUN_ID, {
    runId: RUN_ID,
    baseBranch: "main",
    baseSha: candidate.baseSha,
    worktreePath: candidate.path,
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });

  return { repo, candidatePath: candidate.path, preWaveSha: candidate.baseSha };
}

describe("wave failed attempt", () => {
  let root: string;
  let savedClaudeBin: string | undefined;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-wave-failed-");
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
  });

  afterEach(async () => {
    if (savedClaudeBin === undefined) {
      delete process.env.LOOPSYNC_CLAUDE_BIN;
    } else {
      process.env.LOOPSYNC_CLAUDE_BIN = savedClaudeBin;
    }
    await removeTempDir(root);
  });

  it("saves an error_max_turns attempt's dirty work to a ref for the next attempt", async () => {
    const fixture = await setupRun(root);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeMaxTurnsHarness(root);

    const result = await executeWave(
      waveInputSchema.parse({
        runId: RUN_ID,
        harness: "claude",
        maxWorkers: 4,
        dryRun: false,
      }),
      { repoRoot: fixture.repo },
      NO_WAIT
    );

    expect(result.action).toBe("failed");
    const reason = result.tasks[0]?.reason ?? "";
    // One clear reason: the cause, plus the promise that the work was kept for retry.
    expect(reason).toContain("Worker exited with code 1");
    expect(reason).toContain("uncommitted changes saved for retry");
    expect(reason).not.toContain("Worker left uncommitted changes");
    expect(reason).not.toContain("Worker made no commits");
    expect(reason).not.toContain("Worker changed no files");

    // The failed attempt's work is reachable at refs/loopsync/<run>/<task>/a1.
    const ref = `refs/loopsync/${RUN_ID}/T1/a1`;
    const refSha = (await git(fixture.repo, ["rev-parse", "--verify", "--quiet", ref])).trim();
    expect(refSha).toMatch(/^[0-9a-f]{40}$/);
    expect((await git(fixture.repo, ["show", `${ref}:README.md`])).trim()).toContain(
      "worker edit"
    );
    expect((await git(fixture.repo, ["log", "--format=%s", "-1", ref])).trim()).toBe(
      "wip: failed attempt for T1"
    );

    // The retry prompt can reuse that ref next wave.
    const task = (await readTasks(fixture.repo, RUN_ID)).tasks[0];
    expect(task?.status).toBe("failed");
    expect(task?.savedRef).toBe(ref);

    // The candidate itself was rolled back; the work lives only on the ref.
    expect((await git(fixture.candidatePath, ["rev-parse", "HEAD"])).trim()).toBe(
      fixture.preWaveSha
    );
    expect((await git(fixture.candidatePath, ["status", "--porcelain"])).trim()).toBe("");
  });
});
