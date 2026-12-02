import { join } from "node:path";
import type { HarnessName } from "../harnesses/index.js";
import { logsDir, runDirectory, type Task, type TasksJson } from "../state/store.js";
import { DEFAULT_MAX_RENDER_CHARS, renderFailureEnvelopes } from "./envelopes.js";
import { parseFailureEnvelopes } from "./repair.js";
import { readOptional, tail } from "./util.js";

/** Static worker contract; part of the cache-stable prompt prefix (no ids, no timestamps). */
export function workerRules(): string {
  return [
    "# loopsync worker rules",
    "- You run inside an isolated git worktree. Work only in the current directory.",
    "- Change only the task's owned paths (if listed). Never edit protected paths.",
    "- Read the task's `context` ranges first. Do not read whole files to find them.",
    "- Use Grep/Glob or `rg` with targeted line ranges, not whole-file reads.",
    "- Make the first edit early and iterate; do not spend the attempt only exploring.",
    "- Do not run tests, typechecks, builds, or `loopsync verify`. loopsync runs the checks after you exit and returns any failures on the next attempt.",
    "- Do not commit. Leave your changes in the working tree; loopsync commits them after you exit.",
    "- Never push, never switch branches, never reset, rebase, or amend.",
    '- End your final message with one fenced ```json WorkerReport block: {"status": "done" | "partial" | "blocked", "summary": "<max 500 chars>", "changedFiles": ["<path>"], "notes": "<optional, max 1000 chars>"}.',
    "- When your edits are complete, emit the WorkerReport and exit.",
  ].join("\n");
}

/**
 * Worker prompt: a shared static prefix (AGENTS.md + pinned SPEC), the task, then a
 * dynamic suffix with the attempt number, last failure excerpts and budget.
 * No timestamps or run ids appear in the prompt.
 */
export async function buildWorkerPrompt(options: {
  candidatePath: string;
  repoRoot: string;
  runId: string;
  wave: number;
  task: Task;
  budget: TasksJson["budget"];
  maxRetries: number;
  harness: HarnessName;
  promptSuffix?: string;
  /** Note about commits reused (or not reused) from a saved worker ref. */
  reuseNote?: string;
}): Promise<string> {
  const runDir = runDirectory(options.repoRoot, options.runId);
  const logDir = logsDir(options.repoRoot, options.runId);
  const [agents, spec, previousWorkerLog, previousVerifyJson] = await Promise.all([
    readOptional(join(options.candidatePath, "AGENTS.md")),
    readOptional(join(runDir, "SPEC.md")),
    readOptional(join(logDir, `wave-${options.wave}-${options.task.id}.log`)),
    readOptional(join(logDir, `wave-${options.wave}-verify.json`)),
  ]);

  const sections: string[] = [workerRules()];
  if (agents.trim()) {
    sections.push(agents.trim());
  }
  sections.push(
    "# Pinned SPEC",
    spec.trim() || "_No SPEC.md was found in the run directory._",
    "# Task",
    [
      `ID: ${options.task.id}`,
      `Title: ${options.task.title}`,
      ...(options.task.description?.trim()
        ? [`Description:\n${options.task.description.trim()}`]
        : []),
      ...(options.task.context?.length
        ? [
            "Start here (read these ranges first, not whole files):",
            ...options.task.context.map((pointer) => `- ${pointer}`),
          ]
        : []),
      `Depends on: ${options.task.dependsOn.join(", ") || "none"}`,
      `Owned paths: ${options.task.ownedPaths.join(", ") || "unrestricted"}`,
    ].join("\n")
  );

  const dynamic: string[] = [
    "## Attempt",
    `Attempt ${options.task.attempts + 1} of at most ${options.maxRetries} for this wave.`,
    `Budget: ${options.budget.maxTaskWallClockSec}s wall clock per task, ` +
      `$${options.budget.maxRunUsd} run budget.`,
  ];
  if (options.reuseNote?.trim()) {
    dynamic.push("## Saved work from an earlier attempt", options.reuseNote.trim());
  }
  const workerTail = tail(previousWorkerLog, 1200);
  if (workerTail) {
    dynamic.push("## Last worker output (tail)", workerTail);
  }
  const verifyFailures = renderFailureEnvelopes(
    parseFailureEnvelopes(previousVerifyJson),
    DEFAULT_MAX_RENDER_CHARS
  );
  if (verifyFailures) {
    dynamic.push("## Last candidate verification failure", verifyFailures);
  }
  sections.push(dynamic.join("\n\n"));

  // The free Markdown after a loop's yaml block is dynamic, so it never touches the
  // cacheable static prefix.
  if (options.promptSuffix?.trim()) {
    sections.push(options.promptSuffix.trim());
  }

  return sections.join("\n\n");
}
