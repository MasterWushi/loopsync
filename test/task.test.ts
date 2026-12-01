import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, getAction } from "../src/actions/registry.js";
import { taskAction, taskInputSchema } from "../src/actions/task.js";
import {
  executionPath,
  readTasks,
  tasksPath,
  writeExecutionMd,
  writeTasks,
  type Task,
  type TasksJson,
} from "../src/state/store.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function makeTask(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    wave: 0,
    dependsOn: [],
    ownedPaths: [],
    status: "pending",
    attempts: 0,
    failureHashes: [],
    commitSha: null,
    ...overrides,
  };
}

function makeTasks(tasks: Task[]): TasksJson {
  return {
    runId: "run-1",
    specSha256: "deadbeef",
    baseBranch: "main",
    currentWave: 0,
    budget: {
      maxTaskWallClockSec: 900,
      maxRunWallClockSec: 3600,
      maxRunUsd: 15,
    },
    tasks,
  };
}

async function seed(dir: string, tasks: Task[]): Promise<TasksJson> {
  const data = makeTasks(tasks);
  await writeTasks(dir, data.runId, data);
  await writeExecutionMd(dir, data.runId, data);
  return data;
}

describe("task action", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-task-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("is registered for CLI and MCP parity", () => {
    expect(actions.map((action) => action.name)).toContain("task");
    expect(getAction("task")).toBe(taskAction);
    expect(taskInputSchema.shape.op.options).toEqual(["list", "add", "set", "retry", "budget"]);
  });

  it("lists tasks and the run budget", async () => {
    await seed(dir, [
      makeTask({ id: "T1", title: "Add probe" }),
      makeTask({ id: "T2", title: "Add verify", wave: 1 }),
    ]);

    const result = await taskAction.handler({ op: "list", runId: "run-1" }, { repoRoot: dir });
    expect(result.op).toBe("list");
    if (result.op !== "list") throw new Error("expected list result");
    expect(result.tasks.map((task) => task.id)).toEqual(["T1", "T2"]);
    expect(result.budget.maxRunUsd).toBe(15);
    expect(result.tasksPath).toBe(join(dir, ".loopsync", "runs", "run-1", "tasks.json"));
  });

  it("validates tasks.json and re-renders EXECUTION.md on list", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Add probe" })]);
    const tasksFile = tasksPath(dir, "run-1");
    const tasksBefore = await readFile(tasksFile, "utf8");
    await writeFile(executionPath(dir, "run-1"), "stale\n", "utf8");

    const result = await taskAction.handler({ op: "list", runId: "run-1" }, { repoRoot: dir });

    expect(result.op).toBe("list");
    const markdown = await readFile(executionPath(dir, "run-1"), "utf8");
    expect(markdown).toContain("Add probe");
    expect(markdown).not.toBe("stale\n");
    expect(await readFile(tasksFile, "utf8")).toBe(tasksBefore);
  });

  it("rejects an invalid dependency graph on list", async () => {
    await seed(dir, [
      makeTask({ id: "T1", title: "Add probe", dependsOn: ["T9"] }),
    ]);

    await expect(
      taskAction.handler({ op: "list", runId: "run-1" }, { repoRoot: dir })
    ).rejects.toThrow(/depends on unknown task/);
  });

  it("adds a task with an auto id and re-renders EXECUTION.md", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Add probe" })]);

    const result = await taskAction.handler(
      {
        op: "add",
        runId: "run-1",
        title: "Add verify",
        wave: 2,
        dependsOn: ["T1"],
        ownedPaths: ["src/verify.ts"],
      },
      { repoRoot: dir }
    );
    expect(result.op).toBe("add");
    if (result.op !== "add") throw new Error("expected add result");
    expect(result.task).toMatchObject({
      id: "T2",
      wave: 2,
      title: "Add verify",
      dependsOn: ["T1"],
      ownedPaths: ["src/verify.ts"],
      status: "pending",
      attempts: 0,
    });

    const stored = await readTasks(dir, "run-1");
    expect(stored.tasks.map((task) => task.id)).toEqual(["T1", "T2"]);
    const markdown = await readFile(executionPath(dir, "run-1"), "utf8");
    expect(markdown).toContain("Add verify");
    expect(markdown).toContain("## Wave 2");
  });

  it("adds a task after the highest numeric suffix", async () => {
    await seed(dir, [
      makeTask({ id: "T3", title: "Third" }),
      makeTask({ id: "probe-7", title: "Other" }),
    ]);
    const result = await taskAction.handler(
      { op: "add", runId: "run-1", title: "Next" },
      { repoRoot: dir }
    );
    if (result.op !== "add") throw new Error("expected add result");
    expect(result.task.id).toBe("T8");
    expect(result.task.wave).toBe(0);
    expect(result.task.dependsOn).toEqual([]);
    expect(result.task.ownedPaths).toEqual([]);
  });

  it("sets task fields with `set` and rejects an unknown id", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Old", ownedPaths: ["a.ts"] })]);

    const result = await taskAction.handler(
      {
        op: "set",
        runId: "run-1",
        id: "T1",
        title: "New",
        wave: 1,
        ownedPaths: ["b.ts"],
      },
      { repoRoot: dir }
    );
    if (result.op !== "set") throw new Error("expected set result");
    expect(result.task).toMatchObject({ id: "T1", title: "New", wave: 1, ownedPaths: ["b.ts"] });

    await expect(
      taskAction.handler({ op: "set", runId: "run-1", id: "T9", title: "x" }, { repoRoot: dir })
    ).rejects.toThrow(/Task T9 not found/);
    await expect(
      taskAction.handler({ op: "set", runId: "run-1", id: "T1" }, { repoRoot: dir })
    ).rejects.toThrow(/requires at least one/);
  });

  it("retries a failed task, keeping attempts and failure hashes", async () => {
    await seed(dir, [
      makeTask({
        id: "T1",
        title: "Flaky",
        status: "failed",
        attempts: 3,
        failureHashes: ["hash-a", "hash-b"],
        commitSha: "deadbee",
      }),
    ]);

    const result = await taskAction.handler(
      { op: "retry", runId: "run-1", id: "T1" },
      { repoRoot: dir }
    );
    if (result.op !== "retry") throw new Error("expected retry result");
    expect(result.task).toMatchObject({
      id: "T1",
      status: "pending",
      attempts: 3,
      failureHashes: ["hash-a", "hash-b"],
      commitSha: null,
    });
    expect((await readTasks(dir, "run-1")).tasks[0]?.status).toBe("pending");
  });

  it("retries a blocked task but refuses done, pending, and running tasks", async () => {
    await seed(dir, [
      makeTask({ id: "T1", title: "Blocked", status: "blocked" }),
      makeTask({ id: "T2", title: "Done", status: "completed" }),
      makeTask({ id: "T3", title: "Pending" }),
      makeTask({ id: "T4", title: "Running", status: "in_progress" }),
    ]);

    const retried = await taskAction.handler(
      { op: "retry", runId: "run-1", id: "T1" },
      { repoRoot: dir }
    );
    if (retried.op !== "retry") throw new Error("expected retry result");
    expect(retried.task.status).toBe("pending");

    await expect(
      taskAction.handler({ op: "retry", runId: "run-1", id: "T2" }, { repoRoot: dir })
    ).rejects.toThrow(/already done/);
    await expect(
      taskAction.handler({ op: "retry", runId: "run-1", id: "T3" }, { repoRoot: dir })
    ).rejects.toThrow(/already pending/);
    await expect(
      taskAction.handler({ op: "retry", runId: "run-1", id: "T4" }, { repoRoot: dir })
    ).rejects.toThrow(/in progress/);
  });

  it("updates the budget and re-renders EXECUTION.md", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Task" })]);

    const result = await taskAction.handler(
      {
        op: "budget",
        runId: "run-1",
        maxRunUsd: 3,
        maxTaskWallClockSec: 120,
        maxRunWallClockSec: 600,
      },
      { repoRoot: dir }
    );
    if (result.op !== "budget") throw new Error("expected budget result");
    expect(result.budget).toEqual({
      maxRunUsd: 3,
      maxTaskWallClockSec: 120,
      maxRunWallClockSec: 600,
    });

    const stored = await readTasks(dir, "run-1");
    expect(stored.budget.maxRunUsd).toBe(3);
    const markdown = await readFile(executionPath(dir, "run-1"), "utf8");
    expect(markdown).toContain("120s/task");
    expect(markdown).toContain("$3/run");

    await expect(
      taskAction.handler({ op: "budget", runId: "run-1" }, { repoRoot: dir })
    ).rejects.toThrow(/requires at least one/);
  });

  it("rejects unknown dependencies, self-dependencies, and cycles", async () => {
    await seed(dir, [
      makeTask({ id: "T1", title: "One" }),
      makeTask({ id: "T2", title: "Two" }),
    ]);

    await expect(
      taskAction.handler(
        { op: "add", runId: "run-1", title: "Bad", dependsOn: ["T9"] },
        { repoRoot: dir }
      )
    ).rejects.toThrow(/unknown task "T9"/);

    await expect(
      taskAction.handler(
        { op: "set", runId: "run-1", id: "T1", dependsOn: ["T1"] },
        { repoRoot: dir }
      )
    ).rejects.toThrow(/cannot depend on itself/);

    const chained = await taskAction.handler(
      { op: "set", runId: "run-1", id: "T1", dependsOn: ["T2"] },
      { repoRoot: dir }
    );
    if (chained.op !== "set") throw new Error("expected set result");
    expect(chained.task.dependsOn).toEqual(["T2"]);

    await expect(
      taskAction.handler(
        { op: "set", runId: "run-1", id: "T2", dependsOn: ["T1"] },
        { repoRoot: dir }
      )
    ).rejects.toThrow(/Dependency cycle detected: T1 -> T2 -> T1/);

    const stored = await readTasks(dir, "run-1");
    expect(stored.tasks.find((task) => task.id === "T2")?.dependsOn).toEqual([]);
  });

  it("parses comma-separated array flags from the CLI", async () => {
    await seed(dir, [
      makeTask({ id: "T1", title: "One", ownedPaths: ["src/a.ts"] }),
      makeTask({ id: "T2", title: "Two" }),
      makeTask({ id: "T3", title: "Three" }),
    ]);

    const cli = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
    const bin = join(REPO_ROOT, "src", "bin", "loopsync.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cli,
        bin,
        "task",
        "set",
        "--run-id",
        "run-1",
        "--id",
        "T1",
        "--depends-on",
        "T2, T3",
        "--owned-paths",
        "",
        "--json",
      ],
      { env: { ...process.env, LOOPSYNC_REPO_ROOT: dir } }
    );

    const parsed = JSON.parse(stdout) as { op: string; task: Task };
    expect(parsed.op).toBe("set");
    expect(parsed.task.dependsOn).toEqual(["T2", "T3"]);
    expect(parsed.task.ownedPaths).toEqual([]);
    expect((await readTasks(dir, "run-1")).tasks[0]?.dependsOn).toEqual(["T2", "T3"]);
  });

  it("accepts description, context, and subject on add and set", async () => {
    await seed(dir, []);
    const added = await taskAction.handler(
      {
        op: "add",
        runId: "run-1",
        title: "Short title",
        description: "Longer worker instructions.",
        context: ["src/a.ts:1-20 main — entry point"],
        subject: "feat: add thing",
      },
      { repoRoot: dir }
    );
    if (added.op !== "add") throw new Error("expected add result");
    expect(added.task.description).toBe("Longer worker instructions.");
    expect(added.task.context).toEqual(["src/a.ts:1-20 main — entry point"]);
    expect(added.task.subject).toBe("feat: add thing");

    const set = await taskAction.handler(
      {
        op: "set",
        runId: "run-1",
        id: "T1",
        description: "New details.",
        context: ["src/b.ts:5-15 helper — call site"],
      },
      { repoRoot: dir }
    );
    if (set.op !== "set") throw new Error("expected set result");
    expect(set.task.description).toBe("New details.");
    expect(set.task.context).toEqual(["src/b.ts:5-15 helper — call site"]);
    expect(set.task.subject).toBe("feat: add thing");
    const stored = (await readTasks(dir, "run-1")).tasks[0];
    expect(stored?.description).toBe("New details.");
    expect(await readFile(executionPath(dir, "run-1"), "utf8")).toContain("Short title");
  });

  it.each([
    [".github/workflows/ci.yml", ".github/workflows/**"],
    ["INVARIANTS.md", "INVARIANTS.md"],
    [".github/**", ".github/workflows/**"],
    ["**", ".github/workflows/**"],
    ["db/migrations/001.sql", "**/migrations/**"],
  ])("rejects add with protected ownedPath %s without writing tasks.json", async (owned, pattern) => {
    await seed(dir, [makeTask({ id: "T1", title: "Existing" })]);
    const before = await readFile(tasksPath(dir, "run-1"), "utf8");
    const error = await taskAction
      .handler(
        { op: "add", runId: "run-1", title: "Bad", ownedPaths: ["src/**", owned] },
        { repoRoot: dir }
      )
      .then(
        () => null,
        (caught: unknown) => caught as Error
      );
    expect(error?.message).toContain("Task T2");
    expect(error?.message).toContain(JSON.stringify(owned));
    expect(error?.message).toContain(JSON.stringify(pattern));
    expect(error?.message).toContain("Fix:");
    expect(await readFile(tasksPath(dir, "run-1"), "utf8")).toBe(before);
  });

  it("rejects set with a protected ownedPath and keeps tasks.json", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Existing", ownedPaths: ["src/**"] })]);
    const before = await readFile(tasksPath(dir, "run-1"), "utf8");
    await expect(
      taskAction.handler(
        { op: "set", runId: "run-1", id: "T1", ownedPaths: ["loopsync.json"] },
        { repoRoot: dir }
      )
    ).rejects.toThrow(/Task T1 ownedPaths entry "loopsync.json" matches protected pattern "loopsync.json"/);
    expect(await readFile(tasksPath(dir, "run-1"), "utf8")).toBe(before);
  });

  it("rejects list of a hand-written tasks.json with a protected ownedPath", async () => {
    await seed(dir, [makeTask({ id: "T1", title: "Hand", ownedPaths: [".github/**"] })]);
    await expect(
      taskAction.handler({ op: "list", runId: "run-1" }, { repoRoot: dir })
    ).rejects.toThrow(/Task T1 .*"\.github\/\*\*".*"\.github\/workflows\/\*\*"/);
  });

  it("accepts src/** and test/** with the default protected paths", async () => {
    await seed(dir, []);
    const added = await taskAction.handler(
      { op: "add", runId: "run-1", title: "Ok", ownedPaths: ["src/**", "test/**", "docs/*.md"] },
      { repoRoot: dir }
    );
    if (added.op !== "add") throw new Error("expected add result");
    expect(added.task.ownedPaths).toEqual(["src/**", "test/**", "docs/*.md"]);
  });
});
