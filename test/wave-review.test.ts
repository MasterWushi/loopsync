import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeWave, waveInputSchema, type WaveDeps } from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import {
  readRunState,
  readTasks,
  runDirectory,
  tasksJsonSchema,
  writeRunState,
  writeTasks,
} from "../src/state/store.js";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "review1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };
const REVIEW_SPEC = [
  "# SPEC",
  "",
  "## Acceptance Criteria",
  "",
  "1. **AC-1** — The task file exists.",
].join("\n");
const APPROVE_JSON =
  '{"verdict":"approve","summary":"Looks good.","criteria":[{"id":"AC-1","verdict":"pass","reason":"implemented"}]}';
const BLOCK_JSON =
  '{"verdict":"block","summary":"Missing work.","criteria":[{"id":"AC-1","verdict":"fail","reason":"missing"}]}';

interface Fixture {
  repo: string;
  worktreePath: string;
  preWaveSha: string;
}

async function setupRun(root: string, mode: "off" | "shadow" | "gated"): Promise<Fixture> {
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
      review: { mode },
      verification: { tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }] },
      // Pin the reviewer so a developer's global profile cannot change the launch.
      roles: { reviewer: { harness: "claude", model: "deepseek-v4.1-flash" } },
    })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  await writeFixture(runDirectory(repo, RUN_ID), "SPEC.md", REVIEW_SPEC);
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
          title: "First",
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
    baseSha: worktree.baseSha,
    worktreePath: worktree.path,
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });

  return { repo, worktreePath: worktree.path, preWaveSha: worktree.baseSha };
}

/**
 * Fake Claude: in a worker worktree it edits and commits; in a review worktree it prints the
 * JSON verdict selected by FAKE_REVIEW_VERDICT without touching the worktree. Every launch
 * records its argv next to its cwd, so a test can prove the reviewer never ran.
 */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-harness.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'printf \'%s\\n\' "$@" > "$(pwd).argv"',
      "dir=$(pwd)",
      'case "$dir" in',
      "  *--review-w*)",
      '    if [ "${FAKE_REVIEW_VERDICT:-approve}" = "approve" ]; then',
      `      printf '%s\\n' '${APPROVE_JSON}'`,
      "    else",
      `      printf '%s\\n' '${BLOCK_JSON}'`,
      "    fi",
      "    exit 0",
      "    ;;",
      "esac",
      'printf "work\\n" > task-T1.txt',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake task commit" >/dev/null',
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

function reviewWorktree(repo: string): string {
  return join(repo, ".loopsync", "worktrees", `${RUN_ID}--review-w0`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runWave(repo: string) {
  return executeWave(
    waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4 }),
    { repoRoot: repo },
    NO_WAIT
  );
}

describe("wave engine review", () => {
  let root: string;
  let savedClaudeBin: string | undefined;
  let savedReviewVerdict: string | undefined;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-wave-review-");
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
    savedReviewVerdict = process.env.FAKE_REVIEW_VERDICT;
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["LOOPSYNC_CLAUDE_BIN", savedClaudeBin],
      ["FAKE_REVIEW_VERDICT", savedReviewVerdict],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await removeTempDir(root);
  });

  it("shadow block records the verdict and still advances", async () => {
    const fixture = await setupRun(root, "shadow");
    process.env.FAKE_REVIEW_VERDICT = "block";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
    expect(result.review?.mode).toBe("shadow");
    expect(result.review?.verdict).toBe("block");
    expect(result.review?.sha).toBe(result.verify?.sha);
    expect(result.tasks[0]).toMatchObject({ taskId: "T1", status: "completed" });
    expect(result.warnings.some((warning) => warning.startsWith("Review verdict block:"))).toBe(
      true
    );

    const state = await readRunState(fixture.repo, RUN_ID);
    expect(state.status).toBe("verified");
    expect(state.engineReview?.verdict).toBe("block");
    expect(state.engineReview?.sha).toBe(result.verify?.sha);
    expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(true);
    // The review worktree is always removed.
    expect(await fileExists(reviewWorktree(fixture.repo))).toBe(false);

    await flushTelemetry();
    const events = (
      await readFile(telemetryStreamPath(fixture.repo, RUN_ID, "events"), "utf8")
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event.kind === "review.verdict")).toMatchObject({
      mode: "shadow",
      verdict: "block",
      sha: result.verify?.sha,
      harness: "claude",
      model: "deepseek-v4.1-flash",
      criteriaTotal: 1,
      criteriaPassed: 0,
      criteriaFailed: 1,
    });
  });

  it("gated block rolls the candidate back and fails the wave with a review reason", async () => {
    const fixture = await setupRun(root, "gated");
    process.env.FAKE_REVIEW_VERDICT = "block";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(false);
    expect(result.action).toBe("failed");
    expect(result.review?.verdict).toBe("block");
    expect(result.tasks[0]?.status).toBe("failed");
    expect(result.tasks[0]?.reason?.startsWith("review: block")).toBe(true);

    const head = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    expect(head).toBe(fixture.preWaveSha);
    expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(false);
    expect(await fileExists(reviewWorktree(fixture.repo))).toBe(false);

    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.tasks[0]?.status).toBe("failed");
    expect(tasks.tasks[0]?.attempts).toBe(1);
    const state = await readRunState(fixture.repo, RUN_ID);
    expect(state.status).toBe("failed");
    expect(state.engineReview?.verdict).toBe("block");
  });

  it("gated approve advances the wave", async () => {
    const fixture = await setupRun(root, "gated");
    process.env.FAKE_REVIEW_VERDICT = "approve";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
    expect(result.review?.verdict).toBe("approve");
    expect(result.tasks[0]?.status).toBe("completed");

    const state = await readRunState(fixture.repo, RUN_ID);
    expect(state.status).toBe("verified");
    expect(state.engineReview?.verdict).toBe("approve");
  });

  it("review.mode off does not launch the reviewer", async () => {
    const fixture = await setupRun(root, "off");
    process.env.FAKE_REVIEW_VERDICT = "block";

    const result = await runWave(fixture.repo);

    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
    expect(result.review).toBeUndefined();
    // The fake writes its argv next to the launch cwd; none exists for a review worktree.
    expect(await fileExists(`${reviewWorktree(fixture.repo)}.argv`)).toBe(false);
    expect((await readRunState(fixture.repo, RUN_ID)).engineReview).toBeUndefined();
  });
});
