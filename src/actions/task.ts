import { z } from "zod";
import { defineAction, type ActionContext } from "./define-action.js";
import {
  readTasks,
  taskSchema,
  tasksJsonSchema,
  tasksPath as tasksPathFor,
  writeExecutionMd,
  writeTasks,
  type Task,
  type TasksJson,
} from "../state/store.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { assertNoProtectedOwnedPaths } from "../guards/circuit-breaker.js";

export const taskInputSchema = z
  .object({
    op: z.enum(["list", "add", "set", "retry", "budget"]),
    runId: z.string().min(1),
    id: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    subject: z.string().optional(),
    wave: z.coerce.number().int().nonnegative().optional(),
    dependsOn: z.array(z.string()).optional(),
    ownedPaths: z.array(z.string()).optional(),
    context: z.array(z.string().min(1)).optional(),
    maxRunUsd: z.coerce.number().nonnegative().optional(),
    maxTaskWallClockSec: z.coerce.number().int().positive().optional(),
    maxRunWallClockSec: z.coerce.number().int().positive().optional(),
  })
  .strict();

export type TaskInput = z.infer<typeof taskInputSchema>;

export type RunBudget = z.infer<typeof tasksJsonSchema>["budget"];

export interface TaskListResult {
  op: "list";
  runId: string;
  budget: RunBudget;
  tasks: Task[];
  tasksPath: string;
  executionPath: string;
}

export interface TaskMutationResult {
  op: "add" | "set" | "retry";
  runId: string;
  task: Task;
  budget: RunBudget;
  tasksPath: string;
  executionPath: string;
}

export interface TaskBudgetResult {
  op: "budget";
  runId: string;
  budget: RunBudget;
  tasksPath: string;
  executionPath: string;
}

export type TaskResult = TaskListResult | TaskMutationResult | TaskBudgetResult;

const SET_FIELDS = [
  "title",
  "description",
  "context",
  "subject",
  "wave",
  "dependsOn",
  "ownedPaths",
] as const;
const BUDGET_FIELDS = [
  "maxRunUsd",
  "maxTaskWallClockSec",
  "maxRunWallClockSec",
] as const;

/** Task ids are `T<n>`; the next id is one past the highest numeric suffix. */
export function nextTaskId(tasks: Task[]): string {
  let max = 0;
  for (const task of tasks) {
    const match = /(\d+)$/.exec(task.id);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return `T${max + 1}`;
}

function taskIds(tasks: Task[]): string {
  return tasks.map((task) => task.id).join(", ") || "none";
}

/**
 * Reject unknown dependencies, self-dependencies, and cycles. Runs on the whole task list
 * before any write so `tasks.json` can never contain a graph `wave` cannot schedule.
 */
export function assertValidDependencies(tasks: Task[]): void {
  const byId = new Map<string, Task>();
  for (const task of tasks) {
    if (byId.has(task.id)) {
      throw new Error(`Duplicate task id ${task.id}.`);
    }
    byId.set(task.id, task);
  }

  for (const task of tasks) {
    for (const dependencyId of task.dependsOn) {
      if (dependencyId === task.id) {
        throw new Error(`Task ${task.id} cannot depend on itself.`);
      }
      if (!byId.has(dependencyId)) {
        throw new Error(
          `Task ${task.id} depends on unknown task ${JSON.stringify(dependencyId)} ` +
            `(known tasks: ${taskIds(tasks)}).`
        );
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(start), id];
      throw new Error(`Dependency cycle detected: ${cycle.join(" -> ")}.`);
    }
    visiting.add(id);
    stack.push(id);
    for (const dependencyId of byId.get(id)?.dependsOn ?? []) {
      visit(dependencyId);
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) {
    visit(task.id);
  }
}

function requireId(input: TaskInput, op: string): string {
  if (!input.id) {
    throw new Error(`task ${op} requires --id <task-id>`);
  }
  return input.id;
}

function findTask(data: TasksJson, id: string): { task: Task; index: number } {
  const index = data.tasks.findIndex((task) => task.id === id);
  const task = data.tasks[index];
  if (!task || index < 0) {
    throw new Error(`Task ${id} not found in run ${data.runId} (tasks: ${taskIds(data.tasks)}).`);
  }
  return { task, index };
}

/** Reject tasks whose ownedPaths hit `guards.protectedPaths`; the wave guard would reject them. */
async function assertNoProtectedTasks(repoRoot: string, tasks: Task[]): Promise<void> {
  const config = (await loadLoopsyncConfig(repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;
  assertNoProtectedOwnedPaths(tasks, config.guards.protectedPaths);
}

/** Validate the whole file, then write it atomically and re-render `EXECUTION.md`. */
async function persist(
  repoRoot: string,
  runId: string,
  data: TasksJson
): Promise<{ parsed: TasksJson; tasksPath: string; executionPath: string }> {
  const parsed = tasksJsonSchema.parse(data);
  assertValidDependencies(parsed.tasks);
  await assertNoProtectedTasks(repoRoot, parsed.tasks);
  const tasksPath = await writeTasks(repoRoot, runId, parsed);
  const executionPath = await writeExecutionMd(repoRoot, runId, parsed);
  return { parsed, tasksPath, executionPath };
}

export async function executeTask(input: TaskInput, ctx: ActionContext): Promise<TaskResult> {
  const repoRoot = ctx.repoRoot;
  const data = await readTasks(repoRoot, input.runId);

  if (input.op === "list") {
    // Validate and re-render the projection so a hand-written tasks.json is checked and
    // EXECUTION.md matches it. `writeExecutionMd` never writes tasks.json itself.
    const parsed = tasksJsonSchema.parse(data);
    assertValidDependencies(parsed.tasks);
    await assertNoProtectedTasks(repoRoot, parsed.tasks);
    const executionPath = await writeExecutionMd(repoRoot, input.runId, parsed);
    return {
      op: "list",
      runId: parsed.runId,
      budget: parsed.budget,
      tasks: parsed.tasks,
      tasksPath: tasksPathFor(repoRoot, input.runId),
      executionPath,
    };
  }

  if (input.op === "budget") {
    const provided = BUDGET_FIELDS.filter((field) => input[field] !== undefined);
    if (provided.length === 0) {
      throw new Error(
        "task budget requires at least one of --max-run-usd, " +
          "--max-task-wall-clock-sec, --max-run-wall-clock-sec"
      );
    }
    const budget = {
      ...data.budget,
      ...(input.maxRunUsd !== undefined ? { maxRunUsd: input.maxRunUsd } : {}),
      ...(input.maxTaskWallClockSec !== undefined
        ? { maxTaskWallClockSec: input.maxTaskWallClockSec }
        : {}),
      ...(input.maxRunWallClockSec !== undefined
        ? { maxRunWallClockSec: input.maxRunWallClockSec }
        : {}),
    };
    const { parsed, tasksPath, executionPath } = await persist(repoRoot, input.runId, {
      ...data,
      budget,
    });
    return { op: "budget", runId: parsed.runId, budget: parsed.budget, tasksPath, executionPath };
  }

  let updatedTask: Task;
  if (input.op === "add") {
    if (!input.title) {
      throw new Error("task add requires --title <title>");
    }
    const id = nextTaskId(data.tasks);
    const task = taskSchema.parse({
      id,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.context !== undefined ? { context: input.context } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      wave: input.wave ?? 0,
      dependsOn: input.dependsOn ?? [],
      ownedPaths: input.ownedPaths ?? [],
    });
    updatedTask = task;
  } else if (input.op === "set") {
    const id = requireId(input, "set");
    if (SET_FIELDS.every((field) => input[field] === undefined)) {
      throw new Error(
        "task set requires at least one of --title, --description, --context, --subject, " +
          "--wave, --depends-on, --owned-paths"
      );
    }
    const { task } = findTask(data, id);
    updatedTask = {
      ...task,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.context !== undefined ? { context: input.context } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.wave !== undefined ? { wave: input.wave } : {}),
      ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
      ...(input.ownedPaths !== undefined ? { ownedPaths: input.ownedPaths } : {}),
    };
  } else {
    const id = requireId(input, "retry");
    const { task } = findTask(data, id);
    if (task.status === "completed" || task.status === "skipped") {
      throw new Error(
        `Task ${id} is ${task.status}; refusing to retry a task that is already done.`
      );
    }
    if (task.status === "pending") {
      throw new Error(`Task ${id} is already pending; nothing to retry.`);
    }
    if (task.status === "in_progress") {
      throw new Error(`Task ${id} is in progress; retry it after the worker finishes.`);
    }
    // failed or blocked: keep attempts and failureHashes, drop the stale commit.
    updatedTask = { ...task, status: "pending", commitSha: null };
  }

  const tasks =
    input.op === "add"
      ? [...data.tasks, updatedTask]
      : data.tasks.map((task) => (task.id === updatedTask.id ? updatedTask : task));
  const { parsed, tasksPath, executionPath } = await persist(repoRoot, input.runId, {
    ...data,
    tasks,
  });
  const persisted = parsed.tasks.find((task) => task.id === updatedTask.id);
  if (!persisted) {
    throw new Error(`Task ${updatedTask.id} disappeared while writing ${input.runId}/tasks.json`);
  }
  return {
    op: input.op,
    runId: parsed.runId,
    task: persisted,
    budget: parsed.budget,
    tasksPath,
    executionPath,
  };
}

export const taskAction = defineAction({
  name: "task",
  description:
    "List, add, edit, retry, or budget the tasks in a run's tasks.json and re-render EXECUTION.md.",
  inputSchema: taskInputSchema,
  handler: (input, ctx) => executeTask(taskInputSchema.parse(input), ctx),
});
