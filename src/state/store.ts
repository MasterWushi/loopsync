import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { redactSecrets } from "../guards/circuit-breaker.js";

export const taskStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "failed",
  "blocked",
  "skipped",
]);

export const taskSchema = z.object({
  id: z.string().min(1),
  wave: z.number().int().nonnegative().default(0),
  title: z.string().min(1),
  /** Optional longer worker instructions; keeps `title` short. Shown in the worker prompt. */
  description: z.string().optional(),
  /**
   * Optional `path:start-end symbol — why` pointers. The worker prompt asks the worker to
   * read these ranges first, so it does not explore the whole repo.
   */
  context: z.array(z.string().min(1)).optional(),
  /** Optional short Conventional Commit subject for the worker commit. */
  subject: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  ownedPaths: z.array(z.string()).default([]),
  status: taskStatusSchema.default("pending"),
  attempts: z.number().int().nonnegative().default(0),
  failureHashes: z.array(z.string()).default([]),
  commitSha: z.string().nullable().default(null),
  /**
   * `refs/loopsync/<runId>/<taskId>/a<attempt>`: commits from an attempt that passed worker
   * inspection but were discarded when the candidate was reset. The next attempt reuses them.
   */
  savedRef: z.string().optional(),
});

export const runBudgetSchema = z.object({
  maxTaskWallClockSec: z.number().int().positive().default(900),
  maxRunWallClockSec: z.number().int().positive().default(3600),
  maxRunUsd: z.number().nonnegative().default(15),
});

export const tasksJsonSchema = z.object({
  runId: z.string().min(1),
  specSha256: z.string().default(""),
  baseBranch: z.string().min(1).default("main"),
  currentWave: z.number().int().nonnegative().default(0),
  budget: runBudgetSchema.default({}),
  tasks: z.array(taskSchema).default([]),
});

export const runStatusSchema = z.enum([
  "initialized",
  "running",
  "verified",
  "pr_open",
  "landed",
  "failed",
]);

export const landReviewSchema = z.object({
  reviewer: z.string().min(1),
  summary: z.string().min(1),
});

export const ciRerunRecordSchema = z.object({
  databaseId: z.number().int().positive(),
  requestedAt: z.string(),
});

export const runLayoutSchema = z.enum(["in-place", "sibling"]);
export type RunLayout = z.infer<typeof runLayoutSchema>;

/** The run's layout; state written before layouts existed counts as "sibling". */
export function runLayout(state: Pick<RunState, "layout">): RunLayout {
  return state.layout ?? "sibling";
}

/** True when the run works directly in the user's linked worktree (no candidate worktree). */
export function isInPlaceRun(state: Pick<RunState, "layout">): boolean {
  return runLayout(state) === "in-place";
}

export const runStateSchema = z.object({
  runId: z.string().min(1),
  issueNumber: z.number().int().positive().optional(),
  prNumber: z.number().int().positive().optional(),
  baseBranch: z.string().min(1).default("main"),
  /** The original base when `start` got a commit SHA; baseBranch is then a branch containing it. */
  baseRef: z.string().min(1).optional(),
  baseSha: z.string().default(""),
  worktreePath: z.string().default(""),
  /** Run branch, recorded so cleanup can find it after the worktree is gone. */
  branch: z.string().min(1).optional(),
  /**
   * Worktree layout. "in-place": the candidate is the user's linked worktree (worktreePath)
   * on its own branch. "sibling": loopsync created the candidate worktree. Absent means sibling.
   */
  layout: runLayoutSchema.optional(),
  specSha256: z.string().optional(),
  status: runStatusSchema.default("initialized"),
  currentWave: z.number().int().nonnegative().default(0),
  ciReruns: z.array(ciRerunRecordSchema).default([]),
  createdAt: z.string().default(() => new Date().toISOString()),
  /** When the run's wall-clock budget started; written by the run's first `wave`. */
  startedAt: z.string().optional(),
  /** Set by `land`: the run branch tip that was merged into the local base branch. */
  landedSha: z.string().optional(),
  landedAt: z.string().optional(),
  review: landReviewSchema.optional(),
  updatedAt: z.string().default(() => new Date().toISOString()),
});

export const driftReceiptSchema = z.object({
  status: z.enum(["clean", "conflicted", "skipped"]),
  targetRef: z.string().optional(),
  conflictedFiles: z.array(z.string()).default([]),
  treeOid: z.string().optional(),
  reason: z.string().optional(),
});

export const tier1ReceiptEntrySchema = z.object({
  id: z.string(),
  cmd: z.string(),
  exitCode: z.number().int(),
  passed: z.boolean(),
  durationMs: z.number().nonnegative(),
  truncated: z.boolean().default(false),
  excerpt: z.string().default(""),
  fullLogPath: z.string().default(""),
  failureHash: z.string().optional(),
  passedWithBaseline: z.boolean().default(false),
  /** Absent on old receipts; absent counts as "full". */
  mode: z.enum(["quick", "full"]).optional(),
  changedFileCount: z.number().int().nonnegative().optional(),
  fullReason: z.string().optional(),
});

export const guardReceiptSchema = z.object({
  ok: z.boolean(),
  changedFiles: z.array(z.string()).default([]),
  totalFiles: z.number().int().nonnegative().default(0),
  totalLines: z.number().int().nonnegative().default(0),
  violations: z.array(z.string()).default([]),
  skippedReason: z.string().optional(),
});

export const tier2AnomalySchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  source: z.string(),
  message: z.string(),
});

export const runtimeArtifactSchema = z.object({
  route: z.string(),
  kind: z.enum(["aria-snapshot", "screenshot", "console-errors"]),
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
});

export const tier2ReceiptSchema = z.object({
  status: z.enum(["passed", "failed", "skipped"]),
  reason: z.string().optional(),
  readyUrl: z.string().default(""),
  durationMs: z.number().nonnegative(),
  artifacts: z.array(runtimeArtifactSchema).default([]),
  anomalies: z.array(tier2AnomalySchema).default([]),
});

export const tier3VerdictSchema = z.object({
  criterionId: z.string().min(1),
  verdict: z.enum(["pass", "fail", "uncertain"]),
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string()).default([]),
  rationale: z.string().optional(),
});

export const tier3ReceiptSchema = z.object({
  mode: z.enum(["shadow", "gated"]),
  model: z.string().default(""),
  overallVerdict: z.enum(["pass", "fail", "escalate", "skipped"]),
  verdicts: z.array(tier3VerdictSchema).default([]),
  latencyMs: z.number().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  reason: z.string().optional(),
});

export const receiptSchema = z.object({
  sha: z.string().min(1),
  runId: z.string().default(""),
  /** Wave that produced this receipt, when verification ran as part of a wave. */
  wave: z.number().int().nonnegative().optional(),
  createdAt: z.string().default(() => new Date().toISOString()),
  passed: z.boolean(),
  drift: driftReceiptSchema,
  tier1: z.array(tier1ReceiptEntrySchema).default([]),
  tier2: tier2ReceiptSchema.optional(),
  tier3: tier3ReceiptSchema.optional(),
  guard: guardReceiptSchema.optional(),
  baseSha: z.string().optional(),
  /** "quick" when any Tier 1 check ran its quick command; absent on old receipts (full). */
  mode: z.enum(["quick", "full"]).optional(),
});

/** True when any Tier 1 check in the receipt ran in quick mode (no `mode` counts as full). */
export function receiptHasQuickChecks(receipt: Pick<VerificationReceipt, "tier1" | "mode">): boolean {
  return receipt.mode === "quick" || receipt.tier1.some((check) => check.mode === "quick");
}

export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type Task = z.infer<typeof taskSchema>;
export type TasksJson = z.infer<typeof tasksJsonSchema>;
export type RunState = z.infer<typeof runStateSchema>;
export type LandReview = z.infer<typeof landReviewSchema>;
export type CiRerunRecord = z.infer<typeof ciRerunRecordSchema>;
export type VerificationReceipt = z.infer<typeof receiptSchema>;
export type Tier2Anomaly = z.infer<typeof tier2AnomalySchema>;
export type RuntimeArtifact = z.infer<typeof runtimeArtifactSchema>;
export type Tier2Receipt = z.infer<typeof tier2ReceiptSchema>;
export type Tier3Verdict = z.infer<typeof tier3VerdictSchema>;
export type Tier3Receipt = z.infer<typeof tier3ReceiptSchema>;

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function assertSafeSegment(value: string, label: string): string {
  if (!value || value === "." || value === ".." || !SAFE_SEGMENT.test(value)) {
    throw new Error(`${label} must match [A-Za-z0-9._-]+ (got ${JSON.stringify(value)})`);
  }
  return value;
}

export function runsRoot(repoRoot: string): string {
  return join(repoRoot, ".loopsync", "runs");
}

export function runDirectory(repoRoot: string, runId: string): string {
  return join(runsRoot(repoRoot), assertSafeSegment(runId, "runId"));
}

export function tasksPath(repoRoot: string, runId: string): string {
  return join(runDirectory(repoRoot, runId), "tasks.json");
}

export function statePath(repoRoot: string, runId: string): string {
  return join(runDirectory(repoRoot, runId), "state.json");
}

export function executionPath(repoRoot: string, runId: string): string {
  return join(runDirectory(repoRoot, runId), "EXECUTION.md");
}

export function logsDir(repoRoot: string, runId: string): string {
  return join(runDirectory(repoRoot, runId), "logs");
}

export function receiptPath(repoRoot: string, runId: string, sha: string): string {
  return join(runDirectory(repoRoot, runId), "receipts", `${assertSafeSegment(sha, "sha")}.json`);
}

/** Write to a sibling temp file, then rename. Never leaves a partially-written target. */
export async function writeFileAtomic(target: string, contents: string): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temp, contents, "utf8");
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function readJsonFile<S extends z.ZodTypeAny>(
  filePath: string,
  schema: S
): Promise<z.infer<S>> {
  const raw = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${reason}`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid data in ${filePath}: ${issues}`);
  }
  return result.data;
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: { redact?: boolean } = {}
): Promise<void> {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  await writeFileAtomic(filePath, options.redact ? redactSecrets(json) : json);
}

export async function writeTasks(
  repoRoot: string,
  runId: string,
  tasks: TasksJson
): Promise<string> {
  const parsed = tasksJsonSchema.parse(tasks);
  const target = tasksPath(repoRoot, runId);
  await writeJsonAtomic(target, parsed);
  return target;
}

export async function readTasks(repoRoot: string, runId: string): Promise<TasksJson> {
  return readJsonFile(tasksPath(repoRoot, runId), tasksJsonSchema);
}

export async function writeRunState(
  repoRoot: string,
  runId: string,
  state: z.input<typeof runStateSchema>
): Promise<string> {
  const parsed = runStateSchema.parse(state);
  const target = statePath(repoRoot, runId);
  await writeJsonAtomic(target, parsed);
  return target;
}

export async function readRunState(repoRoot: string, runId: string): Promise<RunState> {
  return readJsonFile(statePath(repoRoot, runId), runStateSchema);
}

export async function writeReceipt(
  repoRoot: string,
  runId: string,
  receipt: VerificationReceipt
): Promise<string> {
  const parsed = receiptSchema.parse(receipt);
  const target = receiptPath(repoRoot, runId, parsed.sha);
  await writeJsonAtomic(target, parsed, { redact: true });
  return target;
}

export async function readReceipt(
  repoRoot: string,
  runId: string,
  sha: string
): Promise<VerificationReceipt | null> {
  try {
    return await readJsonFile(receiptPath(repoRoot, runId, sha), receiptSchema);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function listRunIds(repoRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(runsRoot(repoRoot), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/** Find a passing receipt for `sha`, optionally restricted to one run. */
export async function findPassingReceipt(
  repoRoot: string,
  sha: string,
  runId?: string
): Promise<VerificationReceipt | null> {
  const candidates = runId ? [assertSafeSegment(runId, "runId")] : await listRunIds(repoRoot);
  for (const candidate of candidates) {
    let names: string[];
    try {
      names = await readdir(join(runDirectory(repoRoot, candidate), "receipts"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      try {
        const receipt = await readJsonFile(
          join(runDirectory(repoRoot, candidate), "receipts", name),
          receiptSchema
        );
        if (receipt.passed && (receipt.sha === sha || receipt.sha.startsWith(sha))) {
          return receipt;
        }
      } catch {
        // Ignore malformed receipts; a corrupt receipt must never authorize a PR.
      }
    }
  }
  return null;
}

function markdownCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function renderExecutionMd(tasks: TasksJson): string {
  const parsed = tasksJsonSchema.parse(tasks);
  const completed = parsed.tasks.filter((task) => task.status === "completed").length;
  const lines: string[] = [
    `# EXECUTION — ${parsed.runId}`,
    "",
    `- Spec SHA-256: \`${parsed.specSha256 || "unknown"}\``,
    `- Base branch: \`${parsed.baseBranch}\``,
    `- Current wave: ${parsed.currentWave}`,
    `- Progress: ${completed}/${parsed.tasks.length} tasks completed`,
    `- Budget: ${parsed.budget.maxTaskWallClockSec}s/task, ` +
      `${parsed.budget.maxRunWallClockSec}s/run, $${parsed.budget.maxRunUsd}/run`,
    "",
    "This file is a projection of `tasks.json`. Edit `tasks.json`; re-render this file.",
    "",
  ];

  if (parsed.tasks.length === 0) {
    lines.push("_No tasks yet._", "");
    return redactSecrets(lines.join("\n"));
  }

  const waves = [...new Set(parsed.tasks.map((task) => task.wave))].sort((a, b) => a - b);
  for (const wave of waves) {
    lines.push(`## Wave ${wave}`, "");
    lines.push(
      "| Task | Title | Status | Depends on | Owned paths | Context | Attempts | Commit |",
      "| :--- | :--- | :--- | :--- | :--- | :--- | ---: | :--- |"
    );
    for (const task of parsed.tasks.filter((entry) => entry.wave === wave)) {
      lines.push(
        `| ${markdownCell(task.id)} | ${markdownCell(task.title)} | ${markdownCell(task.status)} | ` +
          `${markdownCell(task.dependsOn.join(", ") || "—")} | ` +
          `${markdownCell(task.ownedPaths.join(", ") || "—")} | ` +
          `${markdownCell(task.context?.join("<br>") || "—")} | ${task.attempts} | ` +
          `${markdownCell(task.commitSha ?? "—")} |`
      );
    }
    lines.push("");
  }
  return redactSecrets(lines.join("\n"));
}

export async function writeExecutionMd(
  repoRoot: string,
  runId: string,
  tasks: TasksJson
): Promise<string> {
  const target = executionPath(repoRoot, runId);
  await writeFileAtomic(target, renderExecutionMd(tasks));
  return target;
}

/**
 * Public-safe log path for PR bodies: keep only the repo-relative `.loopsync/...` part,
 * so absolute local paths (user name, folder layout) never reach GitHub.
 */
export function displayLogPath(fullLogPath: string): string {
  const normalized = fullLogPath.replaceAll("\\", "/");
  const index = normalized.lastIndexOf(".loopsync/");
  if (index >= 0) {
    return normalized.slice(index);
  }
  return normalized.split("/").pop() ?? "";
}

export function renderReceiptMarkdown(receipt: VerificationReceipt): string {
  const parsed = receiptSchema.parse(receipt);
  const drift =
    parsed.drift.status === "conflicted"
      ? `conflicted (${parsed.drift.conflictedFiles.join(", ") || "unknown files"})`
      : parsed.drift.status === "skipped"
        ? `skipped (${parsed.drift.reason ?? "no ref"})`
        : `clean (${parsed.drift.targetRef ?? "target"})`;

  const lines: string[] = [
    "| Field | Value |",
    "| :--- | :--- |",
    `| Commit | \`${markdownCell(parsed.sha)}\` |`,
    `| Created | ${markdownCell(parsed.createdAt)} |`,
    `| Drift | ${markdownCell(drift)} |`,
    `| Overall | ${parsed.passed ? "PASS" : "FAIL"} |`,
    "",
    "| Check | Command | Exit | Result | Duration | Failure hash | Log |",
    "| :--- | :--- | ---: | :--- | ---: | :--- | :--- |",
  ];

  if (parsed.tier1.length === 0) {
    lines.push("| _none_ | — | — | — | — | — | — |");
  }
  for (const check of parsed.tier1) {
    const outcome = check.passed ? "pass" : check.passedWithBaseline ? "pass (baseline)" : "fail";
    lines.push(
      `| ${markdownCell(check.id)} | \`${markdownCell(check.cmd)}\` | ${check.exitCode} | ` +
        `${outcome} | ${Math.round(check.durationMs)}ms | ` +
        `${markdownCell(check.failureHash ?? "—")} | \`${markdownCell(displayLogPath(check.fullLogPath))}\` |`
    );
  }

  if (parsed.guard) {
    lines.push(
      "",
      `Diff guard: ${parsed.guard.ok ? "pass" : "fail"} ` +
        `(${parsed.guard.totalFiles} files, ${parsed.guard.totalLines} lines)`
    );
    for (const violation of parsed.guard.violations) {
      lines.push(`- ${violation}`);
    }
  }

  if (parsed.tier2) {
    const tier2 = parsed.tier2;
    lines.push(
      "",
      "### Tier 2 — runtime/visual",
      "",
      `Status: ${tier2.status}${tier2.reason ? ` (${markdownCell(tier2.reason)})` : ""}`,
      `Artifacts: ${tier2.artifacts.length}`
    );
    if (tier2.anomalies.length > 0) {
      lines.push(
        "",
        "| Severity | Source | Detail |",
        "| :--- | :--- | :--- |"
      );
      for (const anomaly of tier2.anomalies) {
        lines.push(
          `| ${markdownCell(anomaly.severity)} | ${markdownCell(anomaly.source)} | ` +
            `${markdownCell(anomaly.message)} |`
        );
      }
    }
  }

  if (parsed.tier3) {
    const tier3 = parsed.tier3;
    lines.push(
      "",
      "### Tier 3 — evidence judge",
      "",
      `Mode: ${tier3.mode}`,
      `Verdict: ${tier3.overallVerdict}${tier3.reason ? ` (${markdownCell(tier3.reason)})` : ""}`,
      `Model: ${markdownCell(tier3.model || "—")}`,
      `Latency: ${Math.round(tier3.latencyMs)}ms, estimated cost: $${tier3.estimatedCostUsd}`
    );
    if (tier3.verdicts.length > 0) {
      lines.push(
        "",
        "| Criterion | Verdict | Confidence | Evidence | Rationale |",
        "| :--- | :--- | ---: | :--- | :--- |"
      );
      for (const verdict of tier3.verdicts) {
        lines.push(
          `| ${markdownCell(verdict.criterionId)} | ${markdownCell(verdict.verdict)} | ` +
            `${verdict.confidence} | ${markdownCell(verdict.evidenceRefs.join(", ") || "—")} | ` +
            `${markdownCell(verdict.rationale ?? "—")} |`
        );
      }
    }
  }

  lines.push("");
  return redactSecrets(lines.join("\n"));
}
