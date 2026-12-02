import { access, chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeWave,
  runWorkers,
  waveAction,
  waveInputSchema,
  type WaveDeps,
  type WaveInput,
  type WorkerEntry,
} from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import type { Tier1Check } from "../src/adapters/detector.js";
import {
  logsDir,
  readRunState,
  readTasks,
  runDirectory,
  tasksJsonSchema,
  taskSchema,
  writeRunState,
  writeTasks,
  type Task,
} from "../src/state/store.js";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "run1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };

interface Fixture {
  root: string;
  repo: string;
  origin: string;
  worktreePath: string;
  preWaveSha: string;
}

interface SetupOptions {
  tasks?: Array<Partial<Task> & { id: string; title: string }>;
  tier1?: Tier1Check[];
  staggerMs?: number;
}

async function setupRun(root: string, options: SetupOptions = {}): Promise<Fixture> {
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);

  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n\nTest instructions.\n");
  await writeFixture(repo, "README.md", "base\n");
  const config: Record<string, unknown> = {
    verification: {
      tier1: options.tier1 ?? [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
    },
  };
  if (options.staggerMs !== undefined) {
    config.wave = { fanoutStaggerMs: options.staggerMs };
  }
  await writeFixture(repo, "loopsync.json", JSON.stringify(config));
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  const runDir = runDirectory(repo, RUN_ID);
  await writeFixture(runDir, "SPEC.md", "# SPEC\n\nPinned contract.\n");

  const tasks = tasksJsonSchema.parse({
    runId: RUN_ID,
    specSha256: "0".repeat(64),
    baseBranch: "main",
    currentWave: 0,
    tasks: (options.tasks ?? []).map((task) => ({
      wave: 0,
      dependsOn: [],
      ownedPaths: [],
      status: "pending",
      attempts: 0,
      failureHashes: [],
      commitSha: null,
      ...task,
    })),
  });
  await writeTasks(repo, RUN_ID, tasks);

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

  return { root, repo, origin, worktreePath: worktree.path, preWaveSha: worktree.baseSha };
}

/** Fake harness: edits a task-specific file and commits, or fails when FAKE_MODE=fail. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-harness.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'if [ -n "${FAKE_ARGS_OUT:-}" ]; then printf \'%s\\n\' "$@" > "$FAKE_ARGS_OUT"; fi',
      'if [ -n "${FAKE_SLEEP:-}" ]; then sleep "$FAKE_SLEEP"; fi',
      'if [ "${FAKE_MODE:-ok}" = "fail" ]; then',
      '  echo "fake harness failure" >&2',
      "  exit 1",
      "fi",
      'if [ "${FAKE_MODE:-ok}" = "dirtyfail" ]; then',
      "  dir=$(pwd)",
      "  task=${dir##*--}",
      '  if [ -n "${FAKE_FILE:-}" ]; then',
      '    file="$FAKE_FILE"',
      "  else",
      '    file="task-$task.txt"',
      "  fi",
      '  echo work > "$file"',
      '  echo dirty >> README.md',
      "  exit 1",
      "fi",
      'if [ -n "${FAKE_FILE:-}" ]; then',
      '  file="$FAKE_FILE"',
      "else",
      "  dir=$(pwd)",
      '  task=${dir##*--}',
      '  file="task-$task.txt"',
      "fi",
      "printf 'work %s\\n' \"$(basename \"$(pwd)\")\" > \"$file\"",
      'if [ -n "${FAKE_NO_COMMIT:-}" ]; then exit 0; fi',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake task commit" >/dev/null',
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

async function runWave(
  repo: string,
  deps: WaveDeps,
  overrides: Partial<WaveInput> = {}
): Promise<Awaited<ReturnType<typeof executeWave>>> {
  const input = waveInputSchema.parse({
    runId: RUN_ID,
    harness: "claude",
    maxWorkers: 4,
    dryRun: false,
    ...overrides,
  });
  return executeWave(input, { repoRoot: repo }, deps);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("wave action", () => {
  let root: string;
  let savedClaudeBin: string | undefined;
  let savedFakeMode: string | undefined;
  let savedFakeFile: string | undefined;
  let savedFakeSleep: string | undefined;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-wave-");
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
    savedFakeMode = process.env.FAKE_MODE;
    savedFakeFile = process.env.FAKE_FILE;
    savedFakeSleep = process.env.FAKE_SLEEP;
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["LOOPSYNC_CLAUDE_BIN", savedClaudeBin],
      ["FAKE_MODE", savedFakeMode],
      ["FAKE_FILE", savedFakeFile],
      ["FAKE_SLEEP", savedFakeSleep],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await removeTempDir(root);
  });

  it("starts workers with the configured stagger", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const waits: number[] = [];
    const result = await executeWave(
      waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4, dryRun: false }),
      { repoRoot: fixture.repo },
      { staggerMs: 5000, delay: async (ms) => void waits.push(ms) }
    );

    expect(waits).toEqual([5000]);
    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
  });

  it("uses wave.fanoutStaggerMs from loopsync.json when deps do not set a stagger", async () => {
    const fixture = await setupRun(root, {
      staggerMs: 1234,
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const waits: number[] = [];
    const result = await executeWave(
      waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4, dryRun: false }),
      { repoRoot: fixture.repo },
      { delay: async (ms) => void waits.push(ms) }
    );

    expect(waits).toEqual([1234]);
    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
  });

  it("reports the RAM-scheduled effective worker count", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const waits: number[] = [];
    const result = await executeWave(
      waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 4, dryRun: false }),
      { repoRoot: fixture.repo },
      { staggerMs: 0, delay: async (ms) => void waits.push(ms), freeMem: () => 2 * 1024 ** 3 }
    );

    expect(result.effectiveWorkers).toBe(1);
    expect(result.passed).toBe(true);
    // One worker at a time: T2 starts only after T1 finishes, still after one stagger delay.
    expect(waits).toEqual([0]);
  });

  it("starts worker 1 immediately and workers 2..N at stagger intervals", async () => {
    vi.useFakeTimers();
    try {
      const entries: WorkerEntry[] = ["T1", "T2", "T3"].map((id) => ({
        task: taskSchema.parse({ id, title: `Task ${id}` }),
        worktreePath: "/tmp/worktree",
        branch: `loopsync/${id}`,
        prompt: "",
        logPath: `/tmp/${id}.log`,
      }));
      const started: string[] = [];
      const done = runWorkers(
        entries,
        {
          staggerMs: 5000,
          delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        },
        4,
        async (entry) => {
          started.push(entry.task.id);
          return { task: entry.task, ok: true, commits: [] };
        }
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual(["T1"]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(started).toEqual(["T1"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toEqual(["T1", "T2"]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(started).toEqual(["T1", "T2"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toEqual(["T1", "T2", "T3"]);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a task that changes a path outside ownedPaths", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "Owned", ownedPaths: ["src/**"] }],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const result = await runWave(fixture.repo, NO_WAIT);
    expect(result.passed).toBe(false);
    expect(result.action).toBe("failed");
    expect(result.tasks[0]?.status).toBe("failed");
    expect(result.tasks[0]?.reason).toContain("ownedPaths");

    const head = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    expect(head).toBe(fixture.preWaveSha);
    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.tasks[0]?.attempts).toBe(1);
    expect(tasks.tasks[0]?.failureHashes).toHaveLength(1);
    expect(tasks.tasks[0]?.status).toBe("failed");
  });

  it("cherry-picks successful worker commits onto the candidate", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const result = await runWave(fixture.repo, NO_WAIT);
    expect(result.passed).toBe(true);
    expect(result.action).toBe("advanced");
    expect(result.integrated).toEqual(["T1", "T2"]);
    expect(result.verify?.passed).toBe(true);

    const first = await readFile(join(fixture.worktreePath, "task-T1.txt"), "utf8");
    const second = await readFile(join(fixture.worktreePath, "task-T2.txt"), "utf8");
    expect(first).toContain("run1--T1");
    expect(second).toContain("run1--T2");
    const subjects = await git(fixture.worktreePath, ["log", "--format=%s", "-2"]);
    expect(subjects.match(/fake task commit/g)).toHaveLength(2);

    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.currentWave).toBe(1);
    for (const task of tasks.tasks) {
      expect(task.status).toBe("completed");
      expect(task.commitSha).toMatch(/^[0-9a-f]{40}$/);
    }
    const state = await readRunState(fixture.repo, RUN_ID);
    expect(state.status).toBe("verified");
    expect(state.currentWave).toBe(1);
    const execution = await readFile(join(runDirectory(fixture.repo, RUN_ID), "EXECUTION.md"), "utf8");
    expect(execution).toContain("| completed |");
  });

  it("commits changes a worker left uncommitted, then integrates them", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "No commit" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_NO_COMMIT = "1";
    try {
      const result = await runWave(fixture.repo, NO_WAIT);
      expect(result.passed).toBe(true);
      expect(result.integrated).toEqual(["T1"]);
    } finally {
      delete process.env.FAKE_NO_COMMIT;
    }
    const subject = (await git(fixture.worktreePath, ["log", "--format=%s", "-1"])).trim();
    expect(subject).toBe("feat: No commit");
    const body = await git(fixture.worktreePath, ["log", "--format=%b", "-1"]);
    expect(body).toContain("No commit");
    expect(body).toContain(`Loopsync-Run: ${RUN_ID}`);
    expect(body).toContain("Loopsync-Task: T1");
    expect(body).toContain("Loopsync-Attempt: 1");
    await readFile(join(fixture.worktreePath, "task-T1.txt"), "utf8");
  });

  it("resets the candidate and records a failure hash when candidate verification fails", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First" }],
      tier1: [{ id: "fail", cmd: "false", timeoutSec: 10, required: true }],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const result = await runWave(fixture.repo, NO_WAIT);
    expect(result.passed).toBe(false);
    expect(result.action).toBe("failed");
    expect(result.verify?.passed).toBe(false);
    expect(result.tasks[0]?.status).toBe("failed");
    expect(result.tasks[0]?.failureHash).toMatch(/^[0-9a-f]{16}$/);

    const head = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    expect(head).toBe(fixture.preWaveSha);
    expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(false);

    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.tasks[0]?.attempts).toBe(1);
    expect(tasks.tasks[0]?.failureHashes).toHaveLength(1);
    expect(tasks.tasks[0]?.status).toBe("failed");
    expect(tasks.currentWave).toBe(0);

    const verifyLog = await readFile(join(logsDir(fixture.repo, RUN_ID), "wave-0-verify.log"), "utf8");
    expect(verifyLog).toContain("fail");
  });

  it("renders the retry prompt from compact wave-<n>-verify.json failure envelopes", async () => {
    const failCmd = "echo 'Error: boom expected 1' >&2; exit 1";
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First" }],
      tier1: [
        // The marker is assembled at runtime so the check command string that appears in
        // the launch argv (--allowedTools) never contains the marker itself.
        { id: "pass-check", cmd: "node -e \"console.log('PASS'+'_OUTPUT_MARKER')\"", timeoutSec: 10, required: true },
        { id: "fail-check", cmd: failCmd, timeoutSec: 10, required: true },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const first = await runWave(fixture.repo, NO_WAIT);
    expect(first.action).toBe("failed");

    const envelopes = JSON.parse(
      await readFile(join(logsDir(fixture.repo, RUN_ID), "wave-0-verify.json"), "utf8")
    ) as Array<Record<string, unknown>>;
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({
      source: "tier1",
      checkId: "fail-check",
      command: failCmd,
      exitCode: 1,
    });
    const fullLogPath = envelopes[0]?.fullLogPath;
    expect(typeof fullLogPath).toBe("string");

    process.env.FAKE_ARGS_OUT = join(root, "args.txt");
    process.env.FAKE_FILE = "extra.txt";
    try {
      const second = await runWave(fixture.repo, NO_WAIT);
      expect(second.action).toBe("failed");
      const prompt = await readFile(join(root, "args.txt"), "utf8");

      expect(prompt).toContain("## Last candidate verification failure");
      expect(prompt).toContain("tier1: fail-check");
      expect(prompt).toContain(`command: ${failCmd}`);
      expect(prompt).toContain("exit code: 1");
      expect(prompt).toContain("Error: boom expected 1");
      expect(prompt).toContain(`full log: ${fullLogPath as string}`);
      // The passed check contributes nothing, and the raw receipt JSON is never echoed.
      expect(prompt).not.toContain("pass-check");
      expect(prompt).not.toContain("PASS_OUTPUT_MARKER");
      expect(prompt).not.toContain('"tier1"');
      expect(prompt).not.toContain('"passed"');
    } finally {
      delete process.env.FAKE_ARGS_OUT;
    }
  });

  it("aborts after three identical failure hashes", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First" }],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_MODE = "fail";

    const first = await runWave(fixture.repo, NO_WAIT);
    expect(first.action).toBe("failed");
    expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.attempts).toBe(1);

    const second = await runWave(fixture.repo, NO_WAIT);
    expect(second.action).toBe("failed");
    expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.attempts).toBe(2);

    const third = await runWave(fixture.repo, NO_WAIT);
    expect(third.action).toBe("aborted");
    expect(third.abortReason).toMatch(/Identical failure hash/);
    expect(third.tasks[0]?.status).toBe("blocked");

    const tasks = await readTasks(fixture.repo, RUN_ID);
    expect(tasks.tasks[0]?.attempts).toBe(3);
    expect(tasks.tasks[0]?.failureHashes).toHaveLength(3);
    expect(tasks.tasks[0]?.status).toBe("blocked");
  });

  it("warns when a worker changes a lockfile", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "Lockfile" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "package-lock.json";

    const result = await runWave(fixture.repo, NO_WAIT);

    expect(result.passed).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("package-lock.json");
    expect(result.warnings[0]).toContain("shared linked dependency directory may be stale");
  });

  it("--dry-run prints the plan and changes nothing", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

    const tasksPath = join(runDirectory(fixture.repo, RUN_ID), "tasks.json");
    const statePath = join(runDirectory(fixture.repo, RUN_ID), "state.json");
    const tasksBefore = await readFile(tasksPath, "utf8");
    const stateBefore = await readFile(statePath, "utf8");
    const headBefore = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    const worktreesBefore = await readdir(join(fixture.repo, ".loopsync", "worktrees"));

    const input = waveInputSchema.parse({ runId: RUN_ID, harness: "claude", dryRun: true });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    expect(result.action).toBe("planned");
    expect(result.dryRun).toBe(true);
    expect(result.plan).toHaveLength(2);
    expect(result.plan[0]?.worktreePath).toContain("run1--T1");
    expect(result.plan[0]?.branch).toBe("loopsync/run1--T1");
    expect(result.plan[0]?.argv.args).toContain("-p");
    const configPath = (args: string[]) => args[args.indexOf("--mcp-config") + 1];
    expect(configPath(result.plan[0]!.argv.args)).toContain("T1");
    expect(configPath(result.plan[1]!.argv.args)).toContain("T2");
    expect(configPath(result.plan[0]!.argv.args)).not.toBe(
      configPath(result.plan[1]!.argv.args)
    );

    expect(await readFile(tasksPath, "utf8")).toBe(tasksBefore);
    expect(await readFile(statePath, "utf8")).toBe(stateBefore);
    expect((await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
    expect(await readdir(join(fixture.repo, ".loopsync", "worktrees"))).toEqual(worktreesBefore);
    expect(await fileExists(logsDir(fixture.repo, RUN_ID))).toBe(false);
    expect(await fileExists(join(runDirectory(fixture.repo, RUN_ID), "mcp"))).toBe(false);
  });

  it("--dry-run uses the tasks.json run wall clock over the config value", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    await writeFixture(
      fixture.repo,
      "loopsync.json",
      JSON.stringify({ circuitBreakers: { maxRunWallClockSec: 1 } })
    );
    const tasks = await readTasks(fixture.repo, RUN_ID);
    tasks.budget.maxRunWallClockSec = 3600;
    await writeTasks(fixture.repo, RUN_ID, tasks);
    const state = await readRunState(fixture.repo, RUN_ID);
    await writeRunState(fixture.repo, RUN_ID, {
      ...state,
      startedAt: new Date(Date.now() - 10_000).toISOString(),
    });

    const result = await executeWave(
      waveInputSchema.parse({ runId: RUN_ID, dryRun: true }),
      { repoRoot: fixture.repo }
    );

    expect(result.action).toBe("planned");
    expect(result.plan).toHaveLength(1);
  });

  it("uses the tasks.json task wall clock over the config value", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "Slow" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_SLEEP = "2";
    await writeFixture(
      fixture.repo,
      "loopsync.json",
      JSON.stringify({ circuitBreakers: { maxTaskWallClockSec: 1 } })
    );
    const tasks = await readTasks(fixture.repo, RUN_ID);
    tasks.budget.maxTaskWallClockSec = 60;
    await writeTasks(fixture.repo, RUN_ID, tasks);

    const result = await runWave(fixture.repo, NO_WAIT);

    expect(result.passed).toBe(true);
    expect(result.tasks[0]).toMatchObject({ taskId: "T1", status: "completed" });
  });

  it("writes startedAt when the first wave begins", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    const before = await readRunState(fixture.repo, RUN_ID);
    expect(before.startedAt).toBeUndefined();

    await runWave(fixture.repo, NO_WAIT);

    const after = await readRunState(fixture.repo, RUN_ID);
    expect(after.startedAt).toBeDefined();
    expect(Date.parse(after.startedAt!)).toBeGreaterThanOrEqual(Date.parse(before.createdAt));
  });

  it("keeps an existing startedAt when later waves run", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    const state = await readRunState(fixture.repo, RUN_ID);
    const startedAt = new Date(Date.now() - 5_000).toISOString();
    await writeRunState(fixture.repo, RUN_ID, { ...state, startedAt });

    await runWave(fixture.repo, NO_WAIT);

    const after = await readRunState(fixture.repo, RUN_ID);
    expect(after.startedAt).toBe(startedAt);
  });

  it("--dry-run gives Pi workers rules that tell them not to run checks", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
    const input = waveInputSchema.parse({ runId: RUN_ID, harness: "pi", dryRun: true });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    const prompt = result.plan[0]?.argv.args.at(-1) ?? "";
    expect(prompt).toContain("Do not run tests, typechecks, builds, or `loopsync verify`.");
    expect(prompt).toContain("emit the WorkerReport and exit");
    expect(prompt).not.toContain("Run the project's check commands");
    expect(prompt).not.toContain("MCP tool");
  });

  it("--dry-run puts the task context under the title in the worker prompt", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        {
          id: "T1",
          title: "First",
          context: ["src/a.ts:1-20 main — entry point to extend"],
        },
      ],
    });
    const input = waveInputSchema.parse({ runId: RUN_ID, harness: "pi", dryRun: true });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    const prompt = result.plan[0]?.argv.args.at(-1) ?? "";
    expect(prompt).toContain(
      "Start here (read these ranges first, not whole files):\n- src/a.ts:1-20 main — entry point to extend"
    );
    expect(prompt).toContain("Make the first edit early and iterate");
  });

  it("--dry-run gives Claude workers no Bash rules for the Tier 1 check commands", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First" }],
      tier1: [
        { id: "typecheck", cmd: "npm run typecheck", timeoutSec: 10, required: true },
        {
          id: "test",
          cmd: "npm run test",
          quick: "npx vitest related --run {changedFiles}",
          timeoutSec: 10,
          required: true,
        },
      ],
    });
    const input = waveInputSchema.parse({ runId: RUN_ID, harness: "claude", dryRun: true });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    const args = result.plan[0]?.argv.args ?? [];
    const allowed = (args[args.indexOf("--allowedTools") + 1] ?? "").split(",");
    for (const command of ["npm run typecheck", "npm run test", "npx vitest related --run"]) {
      expect(allowed.filter((tool) => tool.startsWith(`Bash(${command}`))).toEqual([]);
    }
    expect(allowed).toContain("Bash(rg:*)");
  });

  it("--dry-run puts the task description under the title in the worker prompt", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First", description: "Edit src/a.ts and add a test." }],
    });
    const input = waveInputSchema.parse({ runId: RUN_ID, harness: "pi", dryRun: true });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    const prompt = result.plan[0]?.argv.args.at(-1) ?? "";
    expect(prompt).toContain("Title: First\nDescription:\nEdit src/a.ts and add a test.\n");
  });

  it("rejects a protected ownedPath before any worker starts", async () => {
    const fixture = await setupRun(root, {
      tasks: [{ id: "T1", title: "First", ownedPaths: ["src/**", ".github/**"] }],
    });
    const head = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    const error = await runWave(fixture.repo, NO_WAIT).then(
      () => null,
      (caught: unknown) => caught as Error
    );
    expect(error?.message).toContain('Task T1 ownedPaths entry ".github/**"');
    expect(error?.message).toContain('".github/workflows/**"');
    expect(error?.message).toContain("Fix:");
    expect(await fileExists(join(fixture.repo, ".loopsync", "worktrees", `${RUN_ID}-T1`))).toBe(
      false
    );
    expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.status).toBe("pending");
    expect((await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim()).toBe(head);
  });

  it("--dry-run redacts secrets in argv and hides harness env values", async () => {
    const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
    const secret = "sk-ant-abcdefghijklmnopqrst";
    const input = waveInputSchema.parse({
      runId: RUN_ID,
      harness: "opencode",
      dryRun: true,
      promptSuffix: `Use ${secret} for the check.`,
    });
    const result = await waveAction.handler(input, { repoRoot: fixture.repo });

    const argv = result.plan[0]?.argv;
    expect(argv?.env).toEqual({
      OPENCODE_DISABLE_CLAUDE_CODE: "<redacted>",
      OPENCODE_CONFIG_CONTENT: "<redacted>",
    });
    const printed = JSON.stringify(result.plan);
    expect(printed).not.toContain(secret);
    expect(printed).toContain("[REDACTED:anthropic-key]");
  });

  it("fails the task and restores the candidate on a cherry-pick conflict", async () => {
    const fixture = await setupRun(root, {
      tasks: [
        { id: "T1", title: "First" },
        { id: "T2", title: "Second" },
      ],
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_FILE = "shared.txt";

    const result = await runWave(fixture.repo, NO_WAIT);
    expect(result.passed).toBe(false);
    expect(result.action).toBe("failed");
    expect(result.integrated).toEqual([]);
    const failed = result.tasks.find((task) => task.taskId === "T2");
    expect(failed?.status).toBe("failed");
    expect(failed?.reason).toContain("Cherry-pick failed");

    const head = (await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim();
    expect(head).toBe(fixture.preWaveSha);
    expect(await fileExists(join(fixture.worktreePath, "shared.txt"))).toBe(false);
  });

  describe("saved worker refs", () => {
    afterEach(() => {
      delete process.env.FAKE_ARGS_OUT;
    });

    async function refSha(repo: string, ref: string): Promise<string | null> {
      try {
        return (await git(repo, ["rev-parse", "--verify", "--quiet", ref])).trim() || null;
      } catch {
        return null;
      }
    }

    it("keeps worker commits on a ref after a failed candidate verify and reuses them next attempt", async () => {
      const fixture = await setupRun(root, {
        tasks: [{ id: "T1", title: "First" }],
        tier1: [
          { id: "gate", cmd: `test -f '${join(root, "pass")}'`, timeoutSec: 10, required: true },
        ],
      });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

      const first = await runWave(fixture.repo, NO_WAIT);
      expect(first.action).toBe("failed");
      const ref = `refs/loopsync/${RUN_ID}/T1/a1`;
      const saved = await refSha(fixture.repo, ref);
      expect(saved).toMatch(/^[0-9a-f]{40}$/);
      expect((await git(fixture.repo, ["show", `${ref}:task-T1.txt`])).trim()).toContain("run1--T1");
      expect((await git(fixture.repo, ["branch", "--list", "loopsync/run1--T1"])).trim()).toBe("");
      expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.savedRef).toBe(ref);

      // Make the checks pass; the next worker adds one more file on top of the reused commit.
      await writeFile(join(root, "pass"), "");
      process.env.FAKE_FILE = "extra.txt";
      process.env.FAKE_ARGS_OUT = join(root, "args.txt");

      const second = await runWave(fixture.repo, NO_WAIT);
      expect(second.action).toBe("advanced");
      expect(second.warnings).toContain(`Task T1: reused saved commits from ${ref}.`);
      const prompt = await readFile(join(root, "args.txt"), "utf8");
      expect(prompt).toContain("## Saved work from an earlier attempt");
      expect(prompt).toContain(`cherry-picked its 1 commit(s) from ${ref}`);
      expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(true);
      expect(await fileExists(join(fixture.worktreePath, "extra.txt"))).toBe(true);

      const task = (await readTasks(fixture.repo, RUN_ID)).tasks[0];
      expect(task?.status).toBe("completed");
      expect(task?.savedRef).toBeUndefined();
      expect(await refSha(fixture.repo, `refs/loopsync/${RUN_ID}/T1/a2`)).toMatch(/^[0-9a-f]{40}$/);
    });

    it("saves a failed attempt's dirty work and reuses it next attempt", async () => {
      const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
      process.env.FAKE_MODE = "dirtyfail";

      const first = await runWave(fixture.repo, NO_WAIT);
      expect(first.action).toBe("failed");
      const ref = `refs/loopsync/${RUN_ID}/T1/a1`;
      expect(await refSha(fixture.repo, ref)).toMatch(/^[0-9a-f]{40}$/);
      expect((await git(fixture.repo, ["show", `${ref}:task-T1.txt`])).trim()).toBe("work");
      const failed = (await readTasks(fixture.repo, RUN_ID)).tasks[0];
      expect(failed?.status).toBe("failed");
      expect(failed?.savedRef).toBe(ref);
      // The candidate is back at its pre-wave state; the work lives only on the ref.
      expect((await git(fixture.worktreePath, ["rev-parse", "HEAD"])).trim()).toBe(
        fixture.preWaveSha
      );
      expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(false);

      // The dirty guard keeps the full paths: an unstaged edit (` M`) and an untracked file (`??`).
      await flushTelemetry();
      const events = (
        await readFile(telemetryStreamPath(fixture.repo, RUN_ID, "events"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const dirtyTrip = events.find(
        (event) => event.kind === "guard.trip" && event.guard === "dirty"
      );
      expect(dirtyTrip?.paths).toEqual(
        expect.arrayContaining(["README.md", "task-T1.txt"])
      );

      delete process.env.FAKE_MODE;
      process.env.FAKE_FILE = "extra.txt";
      process.env.FAKE_ARGS_OUT = join(root, "args.txt");

      const second = await runWave(fixture.repo, NO_WAIT);
      expect(second.action).toBe("advanced");
      expect(second.warnings).toContain(`Task T1: reused saved commits from ${ref}.`);
      const prompt = await readFile(join(root, "args.txt"), "utf8");
      expect(prompt).toContain("## Saved work from an earlier attempt");
      expect(prompt).toContain(`cherry-picked its 1 commit(s) from ${ref}`);
      expect(await readFile(join(fixture.worktreePath, "README.md"), "utf8")).toContain("dirty");
      expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(true);
      expect(await fileExists(join(fixture.worktreePath, "extra.txt"))).toBe(true);

      const task = (await readTasks(fixture.repo, RUN_ID)).tasks[0];
      expect(task?.status).toBe("completed");
      expect(task?.savedRef).toBeUndefined();
    });

    it("keeps a failed dirty protected-path attempt on a ref but never sets savedRef", async () => {
      const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
      process.env.FAKE_MODE = "dirtyfail";
      process.env.FAKE_FILE = "loopsync.json";

      const result = await runWave(fixture.repo, NO_WAIT);

      expect(result.action).toBe("failed");
      expect(result.tasks[0]?.reason).toContain("Protected paths modified");
      expect(await refSha(fixture.repo, `refs/loopsync/${RUN_ID}/T1/a1`)).toMatch(/^[0-9a-f]{40}$/);
      expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.savedRef).toBeUndefined();
    });

    it("saves the ref of a passing worker when another task fails, but not for the failed task", async () => {
      const fixture = await setupRun(root, {
        tasks: [
          { id: "T1", title: "First" },
          { id: "T2", title: "Second", ownedPaths: ["src/**"] },
        ],
      });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);

      const result = await runWave(fixture.repo, NO_WAIT);
      expect(result.action).toBe("failed");
      expect(result.tasks.find((task) => task.taskId === "T1")?.status).toBe("skipped");
      const tasks = await readTasks(fixture.repo, RUN_ID);
      expect(tasks.tasks.find((task) => task.id === "T1")?.savedRef).toBe(`refs/loopsync/${RUN_ID}/T1/a1`);
      expect(tasks.tasks.find((task) => task.id === "T2")?.savedRef).toBeUndefined();
      // The rejected worker's commits are still kept, only never reused automatically.
      expect(await refSha(fixture.repo, `refs/loopsync/${RUN_ID}/T2/a1`)).toMatch(/^[0-9a-f]{40}$/);
    });

    it("keeps protected-path work on a ref but never sets savedRef", async () => {
      const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
      process.env.FAKE_FILE = "loopsync.json";

      const result = await runWave(fixture.repo, NO_WAIT);
      expect(result.action).toBe("failed");
      expect(result.tasks[0]?.reason).toContain("Protected paths modified");
      expect(await refSha(fixture.repo, `refs/loopsync/${RUN_ID}/T1/a1`)).toMatch(/^[0-9a-f]{40}$/);
      expect((await readTasks(fixture.repo, RUN_ID)).tasks[0]?.savedRef).toBeUndefined();
    });

    it("starts the worker clean and names the ref when saved commits conflict", async () => {
      const fixture = await setupRun(root, { tasks: [{ id: "T1", title: "First" }] });
      // A saved commit that edits README.md from the old base.
      await git(fixture.repo, ["checkout", "-q", "-b", "side", "main"]);
      await writeFixture(fixture.repo, "README.md", "side\n");
      await git(fixture.repo, ["add", "README.md"]);
      await gitCommit(fixture.repo, "side change");
      const ref = `refs/loopsync/${RUN_ID}/T1/a1`;
      await git(fixture.repo, ["update-ref", ref, "side"]);
      await git(fixture.repo, ["checkout", "-q", "main"]);
      // The candidate changes README.md too, so the saved commit cannot apply.
      await writeFixture(fixture.worktreePath, "README.md", "candidate\n");
      await git(fixture.worktreePath, ["add", "README.md"]);
      await gitCommit(fixture.worktreePath, "candidate change");
      const tasks = await readTasks(fixture.repo, RUN_ID);
      await writeTasks(fixture.repo, RUN_ID, {
        ...tasks,
        tasks: tasks.tasks.map((task) => ({ ...task, attempts: 1, status: "failed", savedRef: ref })),
      });
      process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
      process.env.FAKE_ARGS_OUT = join(root, "args.txt");

      const result = await runWave(fixture.repo, NO_WAIT);
      expect(result.action).toBe("advanced");
      expect(result.warnings).toContain(
        `Task T1: saved commits at ${ref} were not reused; the worker starts clean.`
      );
      const prompt = await readFile(join(root, "args.txt"), "utf8");
      expect(prompt).toContain(`left commits at ${ref}, but they did not apply`);
      expect((await readFile(join(fixture.worktreePath, "README.md"), "utf8")).trim()).toBe("candidate");
      expect(await fileExists(join(fixture.worktreePath, "task-T1.txt"))).toBe(true);
    });
  });
});
