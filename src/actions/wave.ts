import { createHash } from "node:crypto";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { defineAction, type ActionContext } from "./define-action.js";
import { runVerify, type VerifyResult } from "./verify.js";
import {
  DEFAULT_MAX_RENDER_CHARS,
  failureEnvelopeSchema,
  failureEnvelopesFromReceipt,
  parseWorkerReport,
  renderFailureEnvelopes,
  type FailureEnvelope,
} from "../engine/envelopes.js";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  detectProject,
  loadLoopsyncConfig,
  type LoopsyncConfig,
} from "../adapters/detector.js";
import { buildWorkerCommitMessage } from "../git/commit-message.js";
import { currentHeadSha, gitOutput } from "../git/drift.js";
import { setupWorktree } from "../git/worktree-setup.js";
import {
  assertInsideWorktree,
  createRefNoOverwrite,
  createWorktree,
  detectWorktreeLayout,
  removeWorktree,
  workerRefName,
} from "../git/worktree.js";
import {
  evaluateFailureHash,
  matchesGlob,
  assertNoProtectedOwnedPaths,
  redactSecrets,
  redactSecretsCounted,
} from "../guards/circuit-breaker.js";
import { deriveWorkerCommandTools } from "../harnesses/claude.js";
import { getHarness, harnessNames, type HarnessName } from "../harnesses/index.js";
import { effectiveWorkerCount, type FreeMemReader } from "../scheduler/ram.js";
import { applyHarnessCapabilities, resolveBuilderRole } from "../config/builder-role.js";
import { parseRoleArgs } from "../config/role-args.js";
import { workerVerifyRule } from "../harnesses/mcp.js";
import { pruneTools } from "../harnesses/tool-pruner.js";
import type { HarnessCommand, HarnessResult } from "../harnesses/types.js";
import {
  isInPlaceRun,
  logsDir,
  readReceipt,
  readRunState,
  readTasks,
  runDirectory,
  writeExecutionMd,
  writeFileAtomic,
  writeRunState,
  writeTasks,
  type Task,
  type TasksJson,
  type VerificationReceipt,
} from "../state/store.js";
import {
  appendTelemetry,
  childTelemetryContext,
  createTelemetryContext,
  emitEvent,
  emitRedaction,
  telemetryDirectory,
  type TelemetryContext,
} from "../telemetry/index.js";
import { buildClaudeTelemetryEnv, writeClaudeTelemetrySettings } from "../telemetry/claude-config.js";
import { parseClaudeStream } from "../telemetry/claude-stream.js";
import { startTelemetryReceiver, type TelemetryReceiver } from "../telemetry/receiver.js";
import { copyTranscripts } from "../telemetry/transcripts.js";

export const waveInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    harness: z.enum(harnessNames).optional(),
    /** Repeatable `--role` values: `<role>=<harness>:<model>[@<provider>]...`. */
    roles: z.array(z.string().min(1)).optional(),
    maxWorkers: z.coerce.number().int().positive().default(4),
    dryRun: z.boolean().default(false),
    /** Extra Markdown appended to the dynamic worker prompt suffix (for example a LOOPS.md body). */
    promptSuffix: z.string().optional(),
  })
  .strict();

export type WaveInput = z.infer<typeof waveInputSchema>;

export type WaveTaskStatus = "completed" | "failed" | "blocked" | "skipped";

/** Who ran an attempt. Recorded on every attempt event. */
interface AttemptIdentity {
  harness: HarnessName;
  model: string;
  provider?: string;
}

/** Role fields shared by `attempt.start`, `attempt.end`, and `attempt.metrics`. */
function attemptRoleFields(identity: AttemptIdentity): Record<string, string> {
  return {
    role: "builder",
    harness: identity.harness,
    model: identity.model,
    ...(identity.provider === undefined ? {} : { provider: identity.provider }),
  };
}

/** Use the same identity on every event when the launch options already carry the model. */
function attemptIdentity(options: {
  harness: HarnessName;
  model: string;
  provider?: string;
}): AttemptIdentity {
  return {
    harness: options.harness,
    model: options.model,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
  };
}

export interface WaveTaskOutcome {
  taskId: string;
  status: WaveTaskStatus;
  reason?: string;
  commitSha?: string;
  failureHash?: string;
}

export interface WavePlanEntry {
  taskId: string;
  title: string;
  worktreePath: string;
  branch: string;
  argv: { cmd: string; args: string[]; env?: Record<string, string> };
}

export interface WaveVerifySummary {
  passed: boolean;
  sha: string;
  receiptPath: string;
}

export interface WaveResult {
  runId: string;
  wave: number | null;
  harness: HarnessName;
  dryRun: boolean;
  /** Workers run in parallel after the RAM scheduler clamps `maxWorkers`. */
  effectiveWorkers: number;
  candidate: { worktreePath: string; branch: string; baseSha: string };
  plan: WavePlanEntry[];
  tasks: WaveTaskOutcome[];
  integrated: string[];
  verify: WaveVerifySummary | null;
  currentWave: number;
  passed: boolean;
  action: "planned" | "none" | "advanced" | "failed" | "aborted";
  abortReason?: string;
  warnings: string[];
}

export interface WaveDeps {
  /** Delay between worker starts. Defaults to `wave.fanoutStaggerMs` from config. */
  staggerMs?: number;
  delay: (ms: number) => Promise<void>;
  /** Telemetry receiver factory; tests replace it to simulate a bind failure. */
  startTelemetryReceiver?: typeof startTelemetryReceiver;
  /** Free host RAM reader for the RAM scheduler. Defaults to `os.freemem`. */
  freeMem?: FreeMemReader;
}

/** Claude worker telemetry for one wave; present only for harness claude with telemetry on. */
interface ClaudeWorkerTelemetry {
  /** Null when the receiver could not bind: no OTLP env and no hooks settings. */
  receiver: TelemetryReceiver | null;
  runDir: string;
  content: boolean;
}

/** `<runDir>/telemetry/<taskId>-a<attempt>.settings.json`: the per-attempt hooks settings file. */
function claudeTelemetrySettingsPath(runDir: string, taskId: string, attempt: number): string {
  return join(runDir, "telemetry", `${taskId}-a${attempt}.settings.json`);
}

/** Write the hooks settings and build the OTLP env for one Claude attempt. Never throws. */
async function prepareClaudeTelemetry(
  telemetry: ClaudeWorkerTelemetry,
  ctx: TelemetryContext,
  taskId: string
): Promise<{ telemetryEnv?: Record<string, string>; telemetrySettingsPath?: string }> {
  const { receiver } = telemetry;
  if (!receiver) {
    return {};
  }
  const attempt = ctx.attempt ?? 1;
  const settingsPath = claudeTelemetrySettingsPath(telemetry.runDir, taskId, attempt);
  try {
    await writeClaudeTelemetrySettings(settingsPath, { baseUrl: receiver.url, taskId, attempt });
  } catch (error) {
    await emitEvent(ctx, "telemetry.degraded", {
      reason: "settings_write_failed",
      error: errorMessage(error),
    });
    return {};
  }
  return {
    telemetrySettingsPath: settingsPath,
    telemetryEnv: buildClaudeTelemetryEnv({
      endpoint: receiver.url,
      token: receiver.token,
      runId: ctx.runId,
      taskId,
      attempt,
      wave: ctx.wave ?? 0,
      content: telemetry.content,
    }),
  };
}

/**
 * After a Claude attempt: save redacted stdout under `raw/`, write `attempt.metrics`, and with
 * `telemetry.content` copy the transcripts the hooks reported. Never throws.
 */
async function recordClaudeAttempt(
  telemetry: ClaudeWorkerTelemetry,
  ctx: TelemetryContext,
  taskId: string,
  result: HarnessResult,
  identity: AttemptIdentity,
  workerEnv?: Record<string, string>
): Promise<void> {
  if (ctx.enabled === false) {
    return;
  }
  const attempt = ctx.attempt ?? 1;
  const stdout = result.stdout ?? "";
  try {
    const rawDir = join(telemetryDirectory(ctx.repoRoot, ctx.runId), "raw");
    await mkdir(rawDir, { recursive: true });
    await writeFile(
      join(rawDir, `w${ctx.wave ?? 0}-${taskId}-a${attempt}.stream.jsonl`),
      stdout,
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // Telemetry never fails an attempt.
  }
  try {
    await appendTelemetry(
      ctx,
      "attempts",
      "attempt.metrics",
      {
        ...parseClaudeStream(stdout, { content: telemetry.content }),
        ...attemptRoleFields(identity),
      }
    );
    const { receiver } = telemetry;
    if (receiver) {
      // Hooks may still be in flight when the worker exits.
      await receiver.flush();
      if (telemetry.content) {
        await copyTranscripts(ctx, receiver.transcripts(taskId, attempt), {
          ...(workerEnv ? { env: workerEnv } : {}),
        });
      }
    }
  } catch {
    // Telemetry never fails an attempt.
  }
}

export const DEFAULT_WAVE_DEPS: WaveDeps = {
  staggerMs: 5000,
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface WorkerEntry {
  task: Task;
  worktreePath: string;
  branch: string;
  prompt: string;
  logPath: string;
  /** Worker commits kept at `refs/loopsync/<runId>/<taskId>/a<attempt>` (set once saved). */
  savedRef?: string;
  /** True once the worker worktree was prepared and the harness was started. */
  launched?: boolean;
  /**
   * In-place single-task wave: the worker runs in the candidate itself (the user's linked
   * worktree) on its branch. loopsync never creates, removes, or deletes it.
   */
  direct?: boolean;
  /** `ls-remote` output for a direct worker's branch before launch; a change means a push. */
  remoteBaseline?: string;
}

interface WorkerOutcome {
  task: Task;
  ok: boolean;
  commits: string[];
  commitSha?: string;
  changedPaths?: string[];
  reason?: string;
  failureHash?: string;
  excerpt?: string;
  /** Non-fatal notes, for example from tool pruning. */
  warnings?: string[];
  /** Post-exit worker guards that tripped. */
  guardTrips?: GuardTrip[];
  /** The failed attempt's dirty tree was committed so the next attempt can reuse it. */
  savedForRetry?: boolean;
}

interface FailureRecord {
  taskId: string;
  failureHash: string;
}

/** Worker guards recorded as `guard.trip` events. */
type WorkerGuard = "owned_path" | "protected_path" | "no_change" | "dirty" | "pushed";

interface GuardTrip {
  guard: WorkerGuard;
  paths: string[];
}

/** What `applyFailures` decided for one failed task; becomes a `retry` or `circuit.abort` event. */
interface FailureDecision {
  taskId: string;
  attempt: number;
  failureHash: string;
  decision: "retry" | "identical_failure_hash" | "max_retries";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** git errors carry stdout/stderr on the thrown object; keep the useful part. */
function commandOutput(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    if (typeof record.stderr === "string" && record.stderr.trim()) {
      return record.stderr.trim();
    }
    if (typeof record.stdout === "string" && record.stdout.trim()) {
      return record.stdout.trim();
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
  }
  return errorMessage(error);
}

function splitLines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Paths from `git status --porcelain`. The first three columns are the status and a space,
 * so do not trim before `slice(3)`. For `R  old -> new`, keep the destination.
 */
function porcelainPaths(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const entry = line.slice(3);
    const arrow = entry.lastIndexOf(" -> ");
    paths.push(arrow >= 0 ? entry.slice(arrow + 4) : entry);
  }
  return paths;
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

function tail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(trimmed.length - maxChars);
}

/** Failure envelopes from the previous candidate verification; empty when absent or invalid. */
function parseFailureEnvelopes(text: string): FailureEnvelope[] {
  if (!text.trim()) {
    return [];
  }
  try {
    const result = failureEnvelopeSchema.array().safeParse(JSON.parse(text));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

/** Stable failure hash: redact secrets and remove paths, timestamps and durations. */
function hashText(text: string, cwd: string): string {
  const normalized = redactSecrets(text)
    .replaceAll(cwd, "<WORKTREE>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.\dZ]*\b/g, "<TS>")
    .replace(/\b\d+ms\b/g, "<MS>")
    .trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Hash only the parts of a receipt that should repeat across identical attempts. */
function receiptFailureHash(receipt: VerificationReceipt): string {
  const parts: string[] = [];
  for (const check of receipt.tier1) {
    if (!check.passed) {
      parts.push(`tier1:${check.id}:${check.failureHash ?? String(check.exitCode)}`);
    }
  }
  if (receipt.drift.status === "conflicted") {
    parts.push(`drift:${receipt.drift.conflictedFiles.join(",")}`);
  }
  if (receipt.guard && !receipt.guard.ok) {
    parts.push(`guard:${receipt.guard.violations.join(";")}`);
  }
  const basis = parts.length > 0 ? parts.sort().join("\n") : "unknown";
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

function assertSafeTaskId(taskId: string): void {
  if (!taskId || taskId === "." || taskId === ".." || !/^[A-Za-z0-9._-]+$/.test(taskId)) {
    throw new Error(
      `Task id must match [A-Za-z0-9._-]+ to name a worktree and branch (got ${JSON.stringify(taskId)})`
    );
  }
}

/** Static worker contract; part of the cache-stable prompt prefix (no ids, no timestamps). */
function workerRules(harness: HarnessName): string {
  return [
    "# loopsync worker rules",
    "- You run inside an isolated git worktree. Work only in the current directory.",
    "- Change only the task's owned paths (if listed). Never edit protected paths.",
    "- Read the task's `context` ranges first. Do not read whole files to find them.",
    "- Use Grep/Glob or `rg` with targeted line ranges, not whole-file reads.",
    "- Make the first edit early and iterate; do not spend the attempt only exploring.",
    "- Run the project's check commands directly for fast feedback before calling `verify`.",
    "- Do not commit. Leave your changes in the working tree; loopsync commits them after you exit.",
    "- Never push, never switch branches, never reset, rebase, or amend.",
    workerVerifyRule(harness),
    '- End your final message with one fenced ```json WorkerReport block: {"status": "done" | "partial" | "blocked", "summary": "<max 500 chars>", "changedFiles": ["<path>"], "notes": "<optional, max 1000 chars>"}.',
    "- Stop when `verify` passes and the task is complete.",
  ].join("\n");
}

/**
 * Worker prompt: a shared static prefix (AGENTS.md + pinned SPEC), the task, then a
 * dynamic suffix with the attempt number, last failure excerpts and budget.
 * No timestamps or run ids appear in the prompt.
 */
async function buildWorkerPrompt(options: {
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

  const sections: string[] = [workerRules(options.harness)];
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

async function remoteBranchRefs(repoRoot: string, branch: string): Promise<string> {
  const remotes = splitLines(await gitOutput(repoRoot, ["remote"]));
  if (!remotes.includes("origin")) {
    return "";
  }
  return (
    await gitOutput(repoRoot, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`])
  ).trim();
}

/**
 * A worker branch must not exist on origin. A direct (in-place) worker uses the user's branch,
 * which can already be on origin, so there the remote ref must not change during the attempt.
 */
async function assertBranchNotPushed(
  repoRoot: string,
  branch: string,
  baseline = ""
): Promise<void> {
  const remoteRefs = await remoteBranchRefs(repoRoot, branch);
  if (remoteRefs !== baseline) {
    throw new Error(`Worker pushed ${branch} to origin; workers must commit locally only`);
  }
}

/**
 * Run the post-exit worker guards from V1_DESIGN §2.6:
 * correct worktree toplevel, no remote push, ownedPaths, protected paths, and commits.
 */
/** `-c user.*` fallback args when the repo has no committer identity configured. */
async function gitIdentityArgs(cwd: string): Promise<string[]> {
  let hasIdentity = true;
  try {
    hasIdentity = (await gitOutput(cwd, ["config", "user.email"])).trim().length > 0;
  } catch {
    hasIdentity = false;
  }
  return hasIdentity ? [] : ["-c", "user.name=loopsync", "-c", "user.email=loopsync@localhost"];
}

/**
 * Keep a worker branch's commits (those after `baseSha`) at
 * `refs/loopsync/<runId>/<taskId>/a<attempt>` so deleting the branch never loses them.
 * Returns the ref, or null when the branch is missing or has no commits.
 */
async function saveWorkerRef(
  repoRoot: string,
  runId: string,
  entry: WorkerEntry,
  baseSha: string
): Promise<string | null> {
  if (entry.savedRef) {
    return entry.savedRef;
  }
  const branchRef = `refs/heads/${entry.branch}`;
  let tip: string;
  try {
    tip = (await gitOutput(repoRoot, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`])).trim();
  } catch {
    return null;
  }
  if (!tip) {
    return null;
  }
  const count = Number((await gitOutput(repoRoot, ["rev-list", "--count", `${baseSha}..${tip}`])).trim());
  if (!Number.isFinite(count) || count === 0) {
    return null;
  }
  const ref = await createRefNoOverwrite(
    repoRoot,
    workerRefName(runId, entry.task.id, entry.task.attempts + 1),
    tip
  );
  entry.savedRef = ref;
  return ref;
}

/**
 * Cherry-pick the commits of a saved worker ref onto a fresh worker branch before launch.
 * On a conflict the pick is aborted and the worker starts from a clean branch.
 * Returns the note for the worker prompt.
 */
async function reuseSavedCommits(
  entry: WorkerEntry,
  savedRef: string,
  baseSha: string
): Promise<{ reused: boolean; note: string }> {
  const cwd = entry.worktreePath;
  await assertInsideWorktree(cwd, cwd);
  let commits: string[];
  try {
    commits = splitLines(
      await gitOutput(cwd, ["rev-list", "--reverse", "--no-merges", `${baseSha}..${savedRef}`])
    );
  } catch (error) {
    return {
      reused: false,
      note:
        `loopsync could not read the saved commits at ${savedRef} (${errorMessage(error)}). ` +
        "You start from a clean branch.",
    };
  }
  if (commits.length === 0) {
    return { reused: false, note: "" };
  }
  try {
    // --no-commit: the saved work becomes staged changes, so loopsync commits it with this
    // attempt's changes after the worker exits (workers never commit themselves).
    await gitOutput(cwd, ["cherry-pick", "--no-commit", ...commits]);
    return {
      reused: true,
      note:
        `An earlier attempt of this task did not complete, so loopsync saved its work before ` +
        `resetting the candidate. loopsync cherry-picked its ${commits.length} commit(s) ` +
        `from ${savedRef} into this worktree as uncommitted changes before you started. Review ` +
        "that work, fix what the last failure needs, and do not redo it from scratch.",
    };
  } catch {
    try {
      await gitOutput(cwd, ["cherry-pick", "--abort"]);
    } catch {
      // No sequencer state to abort; the reset below restores the branch.
    }
    await gitOutput(cwd, ["reset", "--hard", baseSha]);
    await gitOutput(cwd, ["clean", "-fd"]);
    return {
      reused: false,
      note:
        `An earlier attempt of this task left commits at ${savedRef}, but they did not apply ` +
        "cleanly to this branch, so you start from a clean branch. You can inspect them with " +
        `\`git log -p ${baseSha}..${savedRef}\` and redo the useful parts.`,
    };
  }
}

/**
 * Set or clear each launched task's `savedRef`. A task keeps a ref when its worker passed
 * inspection (and integration) but the candidate was reset, or when a failed attempt left
 * dirty work that loopsync committed for reuse. Work rejected by another guard (for example
 * protected paths) is saved but never reused automatically.
 */
function applySavedRefs(
  tasks: TasksJson,
  entries: WorkerEntry[],
  outcomeById: Map<string, WorkerOutcome>,
  candidateReset: boolean
): TasksJson {
  const byId = new Map(entries.map((entry) => [entry.task.id, entry]));
  return {
    ...tasks,
    tasks: tasks.tasks.map((task) => {
      const entry = byId.get(task.id);
      const outcome = outcomeById.get(task.id);
      if (!entry?.launched || !outcome) {
        // The worker never ran this wave: keep what the task had.
        return task;
      }
      const next: Task = { ...task };
      delete next.savedRef;
      if (
        candidateReset &&
        entry.savedRef &&
        task.status !== "completed" &&
        (outcome.ok || outcome.savedForRetry)
      ) {
        next.savedRef = entry.savedRef;
      }
      return next;
    }),
  };
}

/** Stage and commit everything the worker left in its worktree (never pushes). */
async function commitWorkerChanges(
  entry: WorkerEntry,
  context: { runId: string; attempt: number },
  options: { failedAttempt?: boolean } = {}
): Promise<void> {
  const message = options.failedAttempt
    ? {
        subject: `wip: failed attempt for ${entry.task.id}`,
        body: "Uncommitted worker work kept on a loopsync ref for the next attempt.",
      }
    : buildWorkerCommitMessage({ task: entry.task, ...context });
  const cwd = entry.worktreePath;
  await assertInsideWorktree(cwd, cwd);
  await gitOutput(cwd, ["add", "-A"]);
  const identity = await gitIdentityArgs(cwd);
  await gitOutput(cwd, [
    ...identity,
    "commit",
    "--no-verify",
    "-m",
    message.subject,
    "-m",
    message.body,
  ]);
}

async function inspectWorker(
  entry: WorkerEntry,
  result: HarnessResult,
  options: {
    repoRoot: string;
    baseSha: string;
    timeoutSec: number;
    config: LoopsyncConfig;
    telemetry: TelemetryContext;
  }
): Promise<WorkerOutcome> {
  const problems: string[] = [];
  const guardTrips: GuardTrip[] = [];
  if (result.timedOut) {
    problems.push(`Worker timed out after ${options.timeoutSec}s`);
  }
  if (result.exitCode !== 0) {
    problems.push(`Worker exited with code ${result.exitCode}`);
  }

  let commits: string[] = [];
  let changed: string[] = [];
  let savedForRetry = false;
  try {
    await assertInsideWorktree(entry.worktreePath, entry.worktreePath);

    // Code is law: loopsync commits the worker's changes itself, so a worker never needs
    // git write permission. The ownedPaths and protected-path guards below check the result.
    const statusOutput = await gitOutput(entry.worktreePath, ["status", "--porcelain"]);
    const dirty = statusOutput.trim();
    if (dirty && problems.length === 0) {
      await commitWorkerChanges(entry, {
        runId: options.telemetry.runId,
        attempt: options.telemetry.attempt ?? entry.task.attempts + 1,
      });
    } else if (dirty) {
      // The attempt failed, but keep its work: commit it so saveWorkerRef captures it and
      // the next attempt can continue. That commit is loopsync's, not the worker's, so the
      // reason must not also claim the worker made no commits or changed no files.
      const cause = problems.join("; ") || "worker failed";
      await commitWorkerChanges(
        entry,
        {
          runId: options.telemetry.runId,
          attempt: options.telemetry.attempt ?? entry.task.attempts + 1,
        },
        { failedAttempt: true }
      );
      savedForRetry = true;
      const dirtyPaths = porcelainPaths(statusOutput);
      problems.splice(
        0,
        problems.length,
        `Worker failed (${cause}); uncommitted changes saved for retry: ${dirtyPaths.slice(0, 5).join("; ")}`
      );
      guardTrips.push({
        guard: "dirty",
        paths: dirtyPaths,
      });
    }

    commits = splitLines(
      await gitOutput(entry.worktreePath, ["rev-list", "--reverse", `${options.baseSha}..HEAD`])
    );

    changed = splitLines(
      await gitOutput(entry.worktreePath, ["diff", "--name-only", `${options.baseSha}..HEAD`])
    );
    // The saved-for-retry commit above is loopsync's, so it says nothing about whether the
    // worker committed or changed files; the single saved-for-retry reason already tells
    // the story. Checking here again would contradict it.
    if (!savedForRetry) {
      if (commits.length === 0) {
        problems.push("Worker made no commits");
      }
      if (changed.length === 0) {
        problems.push("Worker changed no files");
      }
      if (commits.length === 0 || changed.length === 0) {
        guardTrips.push({ guard: "no_change", paths: [] });
      }
    }
    if (entry.task.ownedPaths.length > 0) {
      const outside = changed.filter((path) => !matchesGlob(path, entry.task.ownedPaths));
      if (outside.length > 0) {
        problems.push(`Changed paths outside ownedPaths: ${outside.join(", ")}`);
        guardTrips.push({ guard: "owned_path", paths: outside });
      }
    }
    const protectedMatches = changed.filter((path) =>
      matchesGlob(path, options.config.guards.protectedPaths)
    );
    if (protectedMatches.length > 0) {
      problems.push(`Protected paths modified: ${protectedMatches.join(", ")}`);
      guardTrips.push({ guard: "protected_path", paths: protectedMatches });
    }

    try {
      await assertBranchNotPushed(options.repoRoot, entry.branch, entry.remoteBaseline);
    } catch (error) {
      if (errorMessage(error).startsWith("Worker pushed")) {
        guardTrips.push({ guard: "pushed", paths: [entry.branch] });
      }
      throw error;
    }
  } catch (error) {
    problems.push(errorMessage(error));
  }

  if (problems.length === 0) {
    return { task: entry.task, ok: true, commits, changedPaths: changed };
  }
  const reason = problems.join("; ");
  // Never auto-reuse work that another guard rejected, only a plain failed dirty attempt.
  const guarded = guardTrips.some(
    (trip) =>
      trip.guard === "owned_path" || trip.guard === "protected_path" || trip.guard === "pushed"
  );
  return {
    task: entry.task,
    ok: false,
    commits: [],
    changedPaths: changed,
    guardTrips,
    ...(savedForRetry && !guarded ? { savedForRetry } : {}),
    reason,
    failureHash: hashText(`${reason}\n${tail(result.excerpt, 1000)}`, entry.worktreePath),
    excerpt: tail(result.excerpt, 1000),
  };
}

async function launchWorker(
  entry: WorkerEntry,
  options: {
    repoRoot: string;
    harness: HarnessName;
    /** Resolved builder model and optional provider, passed to the harness launch. */
    model: string;
    provider?: string;
    baseSha: string;
    timeoutSec: number;
    config: LoopsyncConfig;
    budget: TasksJson["budget"];
    mcpConfigDir: string;
    signal?: AbortSignal;
    /** Context for this task's attempt (taskId, attempt, wave, gitSha already set). */
    telemetry: TelemetryContext;
    /** Claude worker telemetry (OTLP env, hooks settings, stream capture); absent otherwise. */
    claudeTelemetry?: ClaudeWorkerTelemetry;
  }
): Promise<WorkerOutcome> {
  const startedAt = Date.now();
  await emitEvent(options.telemetry, "attempt.start", {
    ...attemptRoleFields(attemptIdentity(options)),
    timeoutSec: options.timeoutSec,
  });
  const outcome = await runWorkerAttempt(entry, options);
  await emitWorkerTelemetry(
    options.telemetry,
    outcome,
    Date.now() - startedAt,
    attemptIdentity(options)
  );
  return outcome;
}

/** The worker's report text: stdout when it has content, else the loud log excerpt. */
function workerReportText(result: HarnessResult | undefined): string {
  if (!result) {
    return "";
  }
  return result.stdout && result.stdout.trim() !== "" ? result.stdout : result.excerpt;
}

/** Repo-relative path comparison for report claims; tolerant of `./` and `\` spellings. */
function normalizeClaimPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

interface EnvelopeClaimMismatch {
  claimedNotChanged: string[];
  changedNotClaimed: string[];
}

/**
 * Files a valid WorkerReport claims but did not change, and changed files it did not claim.
 * Undefined when the sets agree. Telemetry only: never decides an outcome.
 */
function envelopeClaimMismatch(
  claimed: string[],
  changed: string[]
): EnvelopeClaimMismatch | undefined {
  const claimedSet = new Set(claimed.map(normalizeClaimPath).filter((path) => path.length > 0));
  const changedSet = new Set(changed.map(normalizeClaimPath).filter((path) => path.length > 0));
  const claimedNotChanged = [...claimedSet].filter((path) => !changedSet.has(path));
  const changedNotClaimed = [...changedSet].filter((path) => !claimedSet.has(path));
  if (claimedNotChanged.length === 0 && changedNotClaimed.length === 0) {
    return undefined;
  }
  return { claimedNotChanged, changedNotClaimed };
}

async function emitWorkerTelemetry(
  telemetry: TelemetryContext,
  attempt: WorkerOutcome & { result?: HarnessResult },
  elapsedMs: number,
  identity: AttemptIdentity
): Promise<void> {
  const { result } = attempt;
  if (result?.redactions) {
    await emitRedaction(telemetry, "worker.log", result.redactions);
  }
  for (const trip of attempt.guardTrips ?? []) {
    await emitEvent(telemetry, "guard.trip", { guard: trip.guard, paths: trip.paths });
  }
  // Compliance telemetry only: a missing or invalid report never changes the attempt outcome.
  const parsedReport = parseWorkerReport(workerReportText(result));
  const report = parsedReport.valid ? parsedReport.report : undefined;
  const claimMismatch = report
    ? envelopeClaimMismatch(report.changedFiles, attempt.changedPaths ?? [])
    : undefined;
  await emitEvent(telemetry, "attempt.end", {
    ...attemptRoleFields(identity),
    exitCode: result?.exitCode ?? null,
    timedOut: result?.timedOut ?? false,
    durationMs: result?.durationMs ?? elapsedMs,
    outcome: attempt.ok ? "passed" : result ? "failed" : "launch_failed",
    envelope_valid: parsedReport.valid,
    ...(claimMismatch ? { envelopeClaimMismatch: claimMismatch } : {}),
    ...(attempt.failureHash ? { failureHash: attempt.failureHash } : {}),
  });
}

async function runWorkerAttempt(
  entry: WorkerEntry,
  options: Parameters<typeof launchWorker>[1]
): Promise<WorkerOutcome & { result?: HarnessResult }> {
  let result: HarnessResult;
  const pruned = await pruneTools({
    task: { id: entry.task.id, title: entry.task.title },
    phase: "work",
    config: options.config.harness.toolPruning,
    cwd: entry.worktreePath,
  });
  const telemetryLaunch = options.claudeTelemetry
    ? await prepareClaudeTelemetry(options.claudeTelemetry, options.telemetry, entry.task.id)
    : {};
  try {
    result = await getHarness(options.harness).launch({
      ...telemetryLaunch,
      cwd: entry.worktreePath,
      prompt: entry.prompt,
      mode: "work",
      maxBudgetUsd: options.budget.maxRunUsd,
      timeoutSec: options.timeoutSec,
      mcpConfigDir: options.mcpConfigDir,
      logPath: entry.logPath,
      inheritUserSettings: options.config.harness.inheritUserSettings,
      extraAllowedTools: [
        ...pruned.tools,
        ...deriveWorkerCommandTools(options.config.verification.tier1),
      ],
      extraMcpServers: pruned.servers,
      model: options.model,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    const reason = `Harness launch failed: ${errorMessage(error)}`;
    return {
      task: entry.task,
      ok: false,
      commits: [],
      reason,
      failureHash: hashText(reason, entry.worktreePath),
      warnings: pruned.warnings,
    };
  }
  if (options.claudeTelemetry) {
    await recordClaudeAttempt(
      options.claudeTelemetry,
      options.telemetry,
      entry.task.id,
      result,
      attemptIdentity(options),
      telemetryLaunch.telemetryEnv
    );
  }
  const outcome = await inspectWorker(entry, result, options);
  return pruned.warnings.length
    ? { ...outcome, warnings: pruned.warnings, result }
    : { ...outcome, result };
}

/** Per-worker MCP config directory; the task id is reduced to a safe single path segment. */
function workerMcpConfigDir(mcpConfigDir: string, taskId: string): string {
  return join(mcpConfigDir, taskId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_"));
}

/**
 * `wave --dry-run` can print or copy the plan. Keep env names visible for debugging but hide
 * their values, and pass argv through the secret redactor (prompts and Codex inline env can
 * otherwise carry credentials).
 */
function redactPlannedCommand(command: HarnessCommand): HarnessCommand {
  return {
    cmd: command.cmd,
    args: command.args.map((arg) => redactSecrets(arg)),
    ...(command.env
      ? {
          env: Object.fromEntries(
            Object.keys(command.env).map((name) => [name, "<redacted>"])
          ),
        }
      : {}),
  };
}

/** Launch at most `maxWorkers` workers in parallel, with a stagger between starts. */
export async function runWorkers(
  entries: WorkerEntry[],
  deps: { staggerMs: number; delay: (ms: number) => Promise<void> },
  maxWorkers: number,
  launch: (entry: WorkerEntry) => Promise<WorkerOutcome>
): Promise<WorkerOutcome[]> {
  const outcomes: WorkerOutcome[] = [];
  let started = 0;
  for (let index = 0; index < entries.length; index += maxWorkers) {
    const batch = entries.slice(index, index + maxWorkers);
    const pending: Promise<WorkerOutcome>[] = [];
    for (const entry of batch) {
      if (started > 0) {
        await deps.delay(deps.staggerMs);
      }
      started += 1;
      pending.push(launch(entry));
    }
    outcomes.push(...(await Promise.all(pending)));
  }
  return outcomes;
}

/** Cherry-pick one worker's commits; abort only this pick when it conflicts. */
async function integrateOutcome(
  outcome: WorkerOutcome,
  candidatePath: string
): Promise<WorkerOutcome> {
  if (!outcome.ok) {
    return outcome;
  }
  try {
    await gitOutput(candidatePath, ["cherry-pick", ...outcome.commits]);
    const commitSha = await currentHeadSha(candidatePath);
    return { ...outcome, commitSha };
  } catch (error) {
    const detail = redactSecrets(commandOutput(error));
    try {
      await gitOutput(candidatePath, ["cherry-pick", "--abort"]);
    } catch {
      // No sequencer state to abort; the reset below still restores the candidate.
    }
    return {
      task: outcome.task,
      ok: false,
      commits: [],
      reason: `Cherry-pick failed: ${detail}`,
      failureHash: hashText(detail, candidatePath),
    };
  }
}

function applyFailures(
  tasksJson: TasksJson,
  records: FailureRecord[],
  config: LoopsyncConfig
): {
  tasks: TasksJson;
  aborted: boolean;
  abortReason?: string;
  decisions: FailureDecision[];
} {
  const byId = new Map(records.map((record) => [record.taskId, record]));
  let aborted = false;
  let abortReason: string | undefined;
  const decisions: FailureDecision[] = [];

  const tasks = tasksJson.tasks.map((task) => {
    const record = byId.get(task.id);
    if (!record) {
      return task;
    }
    const attempts = task.attempts + 1;
    const failureHashes = [...task.failureHashes, record.failureHash];
    const decision = evaluateFailureHash(
      task.failureHashes,
      record.failureHash,
      config.circuitBreakers.identicalFailureAbortCount
    );
    let status: Task["status"] = "failed";
    let kind: FailureDecision["decision"] = "retry";
    if (decision.abort) {
      status = "blocked";
      aborted = true;
      abortReason ??= `Task ${task.id}: ${decision.reason}`;
      kind = "identical_failure_hash";
    } else if (attempts >= config.circuitBreakers.maxWaveRetries) {
      status = "blocked";
      aborted = true;
      abortReason ??= `Task ${task.id} reached maxWaveRetries (${config.circuitBreakers.maxWaveRetries})`;
      kind = "max_retries";
    }
    decisions.push({ taskId: task.id, attempt: attempts, failureHash: record.failureHash, decision: kind });
    return { ...task, attempts, failureHashes, status };
  });

  return {
    tasks: { ...tasksJson, tasks },
    aborted,
    ...(abortReason ? { abortReason } : {}),
    decisions,
  };
}

/** `git reset --hard` is only ever called after the candidate worktree is asserted. */
async function resetCandidate(candidatePath: string, sha: string): Promise<void> {
  await assertInsideWorktree(candidatePath, candidatePath);
  try {
    await gitOutput(candidatePath, ["cherry-pick", "--abort"]);
  } catch {
    // Nothing in progress.
  }
  await gitOutput(candidatePath, ["reset", "--hard", sha]);
}

/**
 * Why an in-place candidate must not be reset, or null when it is safe. The reset is safe only
 * while the candidate is on its branch, HEAD is the tip loopsync made, and preWaveSha is an
 * ancestor, so `reset --hard preWaveSha` drops only this wave's commits.
 */
async function inPlaceRollbackProblem(
  candidatePath: string,
  branch: string,
  preWaveSha: string,
  loopsyncTip: string
): Promise<string | null> {
  const current = (await gitOutput(candidatePath, ["branch", "--show-current"])).trim();
  if (current !== branch) {
    return `the checkout is on ${current || "a detached HEAD"}, not ${branch}`;
  }
  const head = await currentHeadSha(candidatePath);
  if (head !== loopsyncTip) {
    return `HEAD moved to ${head}, not the loopsync commit ${loopsyncTip}`;
  }
  try {
    await gitOutput(candidatePath, ["merge-base", "--is-ancestor", preWaveSha, head]);
  } catch {
    return `${preWaveSha} is not an ancestor of HEAD`;
  }
  return null;
}

/** Emit one `retry` or `circuit.abort` event per failed task. */
async function emitFailureDecisions(
  telemetry: TelemetryContext,
  decisions: FailureDecision[],
  maxRetries: number
): Promise<void> {
  for (const item of decisions) {
    const child = childTelemetryContext(telemetry, { taskId: item.taskId, attempt: item.attempt });
    if (item.decision === "retry") {
      await emitEvent(child, "retry", {
        failureHash: item.failureHash,
        nextAttempt: item.attempt + 1,
        maxRetries,
      });
    } else {
      await emitEvent(child, "circuit.abort", {
        reason: item.decision,
        failureHash: item.failureHash,
        maxRetries,
      });
    }
  }
}

async function writeVerifyFailureLog(
  repoRoot: string,
  runId: string,
  wave: number,
  receipt: VerificationReceipt,
  telemetry: TelemetryContext
): Promise<string> {
  const lines: string[] = [];
  for (const check of receipt.tier1) {
    if (!check.passed) {
      lines.push(`## ${check.id} (exit ${check.exitCode})\n${check.excerpt}`);
    }
  }
  if (receipt.guard && !receipt.guard.ok) {
    lines.push(`## Diff guard\n${receipt.guard.violations.join("\n")}`);
  }
  if (receipt.drift.status === "conflicted") {
    lines.push(`## Drift\n${receipt.drift.conflictedFiles.join("\n")}`);
  }
  const target = join(logsDir(repoRoot, runId), `wave-${wave}-verify.log`);
  const redacted = redactSecretsCounted(lines.join("\n\n"));
  await writeFileAtomic(target, `${redacted.text}\n`);
  await emitRedaction(telemetry, "wave.verify_log", redacted.count);

  // Compact, typed failure envelopes for the next retry prompt (the .log stays for humans).
  const envelopes = failureEnvelopesFromReceipt(receipt);
  const jsonTarget = join(logsDir(repoRoot, runId), `wave-${wave}-verify.json`);
  const redactedJson = redactSecretsCounted(`${JSON.stringify(envelopes, null, 2)}\n`);
  await writeFileAtomic(jsonTarget, redactedJson.text);
  await emitRedaction(telemetry, "wave.verify_json", redactedJson.count);
  return target;
}

async function cleanupWorkers(
  repoRoot: string,
  entries: WorkerEntry[],
  warnings: string[],
  saved: { runId: string; baseSha: string }
): Promise<void> {
  for (const entry of entries) {
    if (entry.launched) {
      try {
        // Keep the worker's commits before its branch is deleted.
        await saveWorkerRef(repoRoot, saved.runId, entry, saved.baseSha);
      } catch (error) {
        warnings.push(
          `Could not save worker commits of ${entry.branch}: ${errorMessage(error)}; kept the branch.`
        );
        continue;
      }
    }
    try {
      await removeWorktree(repoRoot, entry.worktreePath, true);
    } catch {
      try {
        await access(entry.worktreePath);
        warnings.push(`Could not remove worker worktree ${entry.worktreePath}`);
      } catch {
        // The worktree was never created; nothing to remove.
      }
    }
    try {
      const existing = (await gitOutput(repoRoot, ["branch", "--list", entry.branch])).trim();
      if (existing) {
        await gitOutput(repoRoot, ["branch", "-D", entry.branch]);
      }
    } catch (error) {
      warnings.push(`Could not delete worker branch ${entry.branch}: ${errorMessage(error)}`);
    }
  }
  try {
    await gitOutput(repoRoot, ["worktree", "prune"]);
  } catch {
    // Prune is best-effort cleanup.
  }
}

function workerTimeoutSec(deadline: number, maxTaskSec: number): number {
  const remainingSec = Math.floor((deadline - Date.now()) / 1000);
  if (!Number.isFinite(remainingSec)) {
    return maxTaskSec;
  }
  return Math.max(1, Math.min(maxTaskSec, remainingSec));
}

/**
 * Run exactly one wave. Workers start with `wave.fanoutStaggerMs` (5s by default);
 * tests inject `deps` so they never wait for the real stagger.
 */
export async function executeWave(
  input: WaveInput,
  ctx: ActionContext,
  deps: WaveDeps = { delay: DEFAULT_WAVE_DEPS.delay }
): Promise<WaveResult> {
  const runId = input.runId ?? ctx.runId;
  if (!runId) {
    throw new Error("wave requires --run-id (or a run id in the action context)");
  }
  const repoRoot = ctx.repoRoot;
  const tasksJson = await readTasks(repoRoot, runId);
  const state = await readRunState(repoRoot, runId);
  if (!state.worktreePath) {
    throw new Error(`Run ${runId} has no worktreePath in state.json`);
  }
  const candidatePath = state.worktreePath;
  const inPlace = isInPlaceRun(state);
  await assertInsideWorktree(candidatePath, candidatePath);
  if (inPlace) {
    // In-place: the candidate is the user's linked worktree, never the main checkout.
    if (!(await detectWorktreeLayout(candidatePath)).linked) {
      throw new Error(`Run ${runId} is in-place, but ${candidatePath} is not a linked worktree`);
    }
  } else {
    // The candidate must be the run's isolated worktree, never the main checkout.
    const expectedCandidatePath = join(repoRoot, ".loopsync", "worktrees", runId);
    const actualCandidate = await realpath(candidatePath);
    let expectedCandidate: string;
    try {
      expectedCandidate = await realpath(expectedCandidatePath);
    } catch {
      throw new Error(`Run ${runId} worktree not found at ${expectedCandidatePath}`);
    }
    if (actualCandidate !== expectedCandidate) {
      throw new Error(
        `Run ${runId} candidate worktree resolves to ${actualCandidate}, expected ${expectedCandidate}`
      );
    }
  }
  const candidateBranch = (await gitOutput(candidatePath, ["branch", "--show-current"])).trim();
  if (!candidateBranch) {
    throw new Error(`Run ${runId} candidate worktree has a detached HEAD`);
  }
  if (inPlace && state.branch && candidateBranch !== state.branch) {
    throw new Error(
      `Run ${runId} is in-place on branch ${state.branch}, but ${candidatePath} is on ${candidateBranch}`
    );
  }
  const preWaveSha = await currentHeadSha(candidatePath);
  const dirty = (await gitOutput(candidatePath, ["status", "--porcelain"])).trim();
  if (dirty) {
    throw new Error(
      `Candidate worktree ${candidatePath} has uncommitted changes; commit or discard them before running a wave.`
    );
  }
  const config =
    (await loadLoopsyncConfig(repoRoot)) ??
    (await loadLoopsyncConfig(candidatePath)) ??
    DEFAULT_LOOPSYNC_CONFIG;
  // Plan-time check: fail before any worker starts instead of losing its work to the
  // protected-path guard after the attempt.
  assertNoProtectedOwnedPaths(
    tasksJson.tasks.filter((task) => task.status !== "completed" && task.status !== "skipped"),
    config.guards.protectedPaths
  );
  const effectiveDeps = {
    staggerMs: deps.staggerMs ?? config.wave.fanoutStaggerMs,
    delay: deps.delay,
  };
  const builder = await resolveBuilderRole({
    ...(config.roles === undefined ? {} : { repoRoles: config.roles }),
    ...(config.harness.model === undefined ? {} : { harnessModel: config.harness.model }),
    cli: parseRoleArgs(input.roles ?? []),
    ...(input.harness === undefined ? {} : { harnessInput: input.harness }),
    env: process.env,
  });
  const capped = applyHarnessCapabilities(
    builder.role,
    getHarness(builder.role.harness).capabilities
  );
  const builderHarness = capped.role.harness;
  const model = capped.role.model;
  const provider = capped.role.provider;
  const builderIdentity: AttemptIdentity = {
    harness: builderHarness,
    model,
    ...(provider === undefined ? {} : { provider }),
  };
  const runTelemetry = createTelemetryContext({
    repoRoot,
    runId,
    config: config.telemetry,
    gitSha: preWaveSha,
  });
  const claudeTelemetryOn = builderHarness === "claude" && config.telemetry?.enabled !== false;
  const telemetryContent = config.telemetry?.content === true;

  const effectiveWorkers = effectiveWorkerCount(builderHarness, input.maxWorkers, deps.freeMem);
  const baseResult = {
    runId,
    harness: builderHarness,
    dryRun: input.dryRun,
    effectiveWorkers,
    candidate: { worktreePath: candidatePath, branch: candidateBranch, baseSha: preWaveSha },
  };

  const notDone = tasksJson.tasks.filter(
    (task) => task.status !== "completed" && task.status !== "skipped"
  );
  if (notDone.length === 0) {
    return {
      ...baseResult,
      wave: null,
      plan: [],
      tasks: [],
      integrated: [],
      verify: null,
      currentWave: tasksJson.currentWave,
      passed: true,
      action: "none",
      warnings: [],
    };
  }

  const wave = Math.min(...notDone.map((task) => task.wave));
  const waveTasks = tasksJson.tasks.filter((task) => task.wave === wave);
  const runnable = waveTasks.filter(
    (task) => task.status === "pending" || task.status === "failed"
  );
  if (runnable.length === 0) {
    const statuses = [...new Set(waveTasks.map((task) => task.status))].join(", ");
    throw new Error(
      `Wave ${wave} has no pending or failed tasks (statuses: ${statuses}); resolve them before continuing.`
    );
  }

  const byId = new Map(tasksJson.tasks.map((task) => [task.id, task]));
  for (const task of runnable) {
    for (const dependencyId of task.dependsOn) {
      const dependency = byId.get(dependencyId);
      if (!dependency || dependency.status !== "completed") {
        throw new Error(
          `Task ${task.id} in wave ${wave} depends on ${dependencyId}, which is not completed.`
        );
      }
    }
  }

  const waveTelemetry = childTelemetryContext(runTelemetry, { wave });
  const exhausted = runnable.filter(
    (task) => task.attempts >= config.circuitBreakers.maxWaveRetries
  );
  if (exhausted.length > 0 && !input.dryRun) {
    for (const task of exhausted) {
      await emitEvent(childTelemetryContext(waveTelemetry, { taskId: task.id }), "circuit.abort", {
        reason: "max_retries",
        attempts: task.attempts,
        maxRetries: config.circuitBreakers.maxWaveRetries,
      });
    }
  }
  if (exhausted.length > 0) {
    return {
      ...baseResult,
      wave,
      plan: [],
      tasks: [],
      integrated: [],
      verify: null,
      currentWave: tasksJson.currentWave,
      passed: false,
      action: "aborted",
      abortReason: `Task(s) ${exhausted
        .map((task) => task.id)
        .join(", ")} reached maxWaveRetries (${config.circuitBreakers.maxWaveRetries})`,
      warnings: [],
    };
  }

  // The run's wall-clock budget starts at the first wave, not when `start` created the plan.
  const startedAt = state.startedAt ?? new Date().toISOString();
  const runStartedMs = Date.parse(startedAt);
  const maxRunWallClockSec = tasksJson.budget.maxRunWallClockSec;
  const deadline = Number.isFinite(runStartedMs)
    ? runStartedMs + maxRunWallClockSec * 1000
    : Number.POSITIVE_INFINITY;
  if (Date.now() >= deadline) {
    if (!input.dryRun) {
      await emitEvent(waveTelemetry, "circuit.abort", {
        reason: "deadline",
        maxRunWallClockSec,
        taskIds: runnable.map((task) => task.id),
      });
    }
    return {
      ...baseResult,
      wave,
      plan: [],
      tasks: [],
      integrated: [],
      verify: null,
      currentWave: tasksJson.currentWave,
      passed: false,
      action: "aborted",
      abortReason: `Run wall clock exceeded maxRunWallClockSec (${maxRunWallClockSec}s)`,
      warnings: [],
    };
  }

  const mcpConfigDir = join(runDirectory(repoRoot, runId), "mcp");
  const timeoutSec = workerTimeoutSec(deadline, tasksJson.budget.maxTaskWallClockSec);
  const workerEntries: WorkerEntry[] = [];
  // In-place with one runnable task: the worker runs in the candidate on its branch.
  const direct = inPlace && runnable.length === 1;
  for (const task of runnable) {
    const workerName = `${runId}--${task.id}`;
    workerEntries.push({
      task,
      worktreePath: direct ? candidatePath : join(repoRoot, ".loopsync", "worktrees", workerName),
      branch: direct ? candidateBranch : `loopsync/${workerName}`,
      prompt: "",
      logPath: join(logsDir(repoRoot, runId), `wave-${wave}-${task.id}.log`),
      ...(direct ? { direct: true } : {}),
    });
  }

  if (input.dryRun) {
    const harness = getHarness(builderHarness);
    const plan: WavePlanEntry[] = [];
    for (const entry of workerEntries) {
      assertSafeTaskId(entry.task.id);
      const prompt = await buildWorkerPrompt({
        candidatePath,
        repoRoot,
        runId,
        wave,
        task: entry.task,
        budget: tasksJson.budget,
        maxRetries: config.circuitBreakers.maxWaveRetries,
        harness: builderHarness,
        ...(input.promptSuffix ? { promptSuffix: input.promptSuffix } : {}),
      });
      const pruned = await pruneTools({
        task: { id: entry.task.id, title: entry.task.title },
        phase: "work",
        config: config.harness.toolPruning,
        cwd: repoRoot,
      });
      const argv = redactPlannedCommand(
        harness.buildArgv({
          cwd: entry.worktreePath,
          prompt,
          mode: "work",
          maxBudgetUsd: tasksJson.budget.maxRunUsd,
          timeoutSec,
          mcpConfigDir: workerMcpConfigDir(mcpConfigDir, entry.task.id),
          logPath: entry.logPath,
          inheritUserSettings: config.harness.inheritUserSettings,
          extraAllowedTools: [
            ...pruned.tools,
            ...deriveWorkerCommandTools(config.verification.tier1),
          ],
          extraMcpServers: pruned.servers,
          ...(model ? { model } : {}),
          // The plan shows the settings path; the token exists only in a live wave's env.
          ...(claudeTelemetryOn
            ? {
                telemetrySettingsPath: claudeTelemetrySettingsPath(
                  runDirectory(repoRoot, runId),
                  entry.task.id,
                  entry.task.attempts + 1
                ),
              }
            : {}),
        })
      );
      plan.push({
        taskId: entry.task.id,
        title: entry.task.title,
        worktreePath: entry.worktreePath,
        branch: entry.branch,
        argv,
      });
    }
    return {
      ...baseResult,
      wave,
      plan,
      tasks: [],
      integrated: [],
      verify: null,
      currentWave: tasksJson.currentWave,
      passed: true,
      action: "planned",
      warnings: [...capped.warnings],
    };
  }

  const warnings: string[] = [];
  for (const warning of capped.warnings) {
    if (!warnings.includes(warning)) {
      warnings.push(warning);
    }
  }
  const outcomeById = new Map<string, WorkerOutcome>();
  // In-place: the candidate HEAD after loopsync's own last change. A rollback resets to
  // preWaveSha only while HEAD is still here, so it removes only this wave's commits.
  let loopsyncTip = preWaveSha;
  const rollbackCandidate = async (): Promise<void> => {
    if (!inPlace) {
      await resetCandidate(candidatePath, preWaveSha);
      return;
    }
    const problem = await inPlaceRollbackProblem(
      candidatePath,
      candidateBranch,
      preWaveSha,
      loopsyncTip
    );
    if (problem) {
      warnings.push(
        `Did not roll back ${candidatePath} to ${preWaveSha}: ${problem}. Check the branch by hand.`
      );
      return;
    }
    await resetCandidate(candidatePath, preWaveSha);
    if (direct) {
      // The tree was clean before the wave, so untracked files are the worker's.
      await gitOutput(candidatePath, ["clean", "-fd"]);
    }
  };
  let tasksAfter = tasksJson;
  let verifySummary: WaveVerifySummary | null = null;
  let action: WaveResult["action"] = "failed";
  let abortReason: string | undefined;
  let passed = false;

  await writeRunState(repoRoot, runId, {
    ...state,
    startedAt,
    status: "running",
    updatedAt: new Date().toISOString(),
  });
  const waveStartedAt = Date.now();
  await emitEvent(waveTelemetry, "wave.start", {
    harness: builderHarness,
    model: model ?? null,
    taskIds: runnable.map((task) => task.id),
    taskCount: runnable.length,
    attempts: Object.fromEntries(runnable.map((task) => [task.id, task.attempts + 1])),
    maxWorkers: input.maxWorkers,
    effectiveWorkers,
  });
  const taskTelemetry = (task: Task): TelemetryContext =>
    childTelemetryContext(waveTelemetry, { taskId: task.id, attempt: task.attempts + 1 });

  // One receiver per wave for Claude OTLP data and HTTP hooks. A bind failure degrades
  // telemetry and never fails the wave.
  let claudeTelemetry: ClaudeWorkerTelemetry | undefined;
  let openReceiver: TelemetryReceiver | null = null;
  let exportErrors = 0;
  if (claudeTelemetryOn) {
    try {
      openReceiver = await (deps.startTelemetryReceiver ?? startTelemetryReceiver)({
        ctx: waveTelemetry,
        content: telemetryContent,
        export: config.telemetry?.export ?? null,
      });
    } catch (error) {
      await emitEvent(waveTelemetry, "telemetry.degraded", {
        reason: "receiver_bind_failed",
        error: errorMessage(error),
      });
    }
    claudeTelemetry = {
      receiver: openReceiver,
      runDir: runDirectory(repoRoot, runId),
      content: telemetryContent,
    };
  }
  const closeReceiver = async (): Promise<void> => {
    const receiver = openReceiver;
    openReceiver = null;
    if (!receiver) {
      return;
    }
    try {
      await receiver.flush();
    } catch {
      // Close anyway.
    }
    exportErrors = receiver.exportErrors();
    await receiver.close();
  };

  try {
    // Recreate worker worktrees from the candidate HEAD. Stale workers from a crashed
    // invocation are removed first.
    const detected = await detectProject(repoRoot);
    const launchEntries: WorkerEntry[] = [];
    for (const entry of workerEntries) {
      try {
        assertSafeTaskId(entry.task.id);
        if (entry.direct) {
          // No worker worktree or branch: the worker runs in the candidate itself.
          entry.remoteBaseline = await remoteBranchRefs(repoRoot, entry.branch);
          let reuseNote: string | undefined;
          if (entry.task.savedRef) {
            const reuse = await reuseSavedCommits(entry, entry.task.savedRef, preWaveSha);
            reuseNote = reuse.note || undefined;
            if (reuseNote) {
              warnings.push(
                reuse.reused
                  ? `Task ${entry.task.id}: reused saved commits from ${entry.task.savedRef}.`
                  : `Task ${entry.task.id}: saved commits at ${entry.task.savedRef} were not reused; the worker starts clean.`
              );
            }
          }
          entry.prompt = await buildWorkerPrompt({
            candidatePath,
            repoRoot,
            runId,
            wave,
            task: entry.task,
            budget: tasksJson.budget,
            maxRetries: config.circuitBreakers.maxWaveRetries,
            harness: builderHarness,
            ...(input.promptSuffix ? { promptSuffix: input.promptSuffix } : {}),
            ...(reuseNote ? { reuseNote } : {}),
          });
          entry.launched = true;
          launchEntries.push(entry);
          continue;
        }
        await removeWorktree(repoRoot, entry.worktreePath, true).catch(() => undefined);
        await gitOutput(repoRoot, ["branch", "-D", entry.branch]).catch(() => undefined);
        const leftover = (await gitOutput(repoRoot, ["branch", "--list", entry.branch])).trim();
        if (leftover) {
          throw new Error(`Worker branch ${entry.branch} is still checked out in another worktree`);
        }
        await createWorktree(repoRoot, entry.branch, preWaveSha, `${runId}--${entry.task.id}`);
        let reuseNote: string | undefined;
        if (entry.task.savedRef) {
          const reuse = await reuseSavedCommits(entry, entry.task.savedRef, preWaveSha);
          reuseNote = reuse.note || undefined;
          if (reuseNote) {
            warnings.push(
              reuse.reused
                ? `Task ${entry.task.id}: reused saved commits from ${entry.task.savedRef}.`
                : `Task ${entry.task.id}: saved commits at ${entry.task.savedRef} were not reused; the worker starts clean.`
            );
          }
        }
        await setupWorktree(repoRoot, entry.worktreePath, config, detected, {
          logDir: logsDir(repoRoot, runId),
          maxChars: config.circuitBreakers.toolOutputMaxChars,
        });
        entry.prompt = await buildWorkerPrompt({
          candidatePath,
          repoRoot,
          runId,
          wave,
          task: entry.task,
          budget: tasksJson.budget,
          maxRetries: config.circuitBreakers.maxWaveRetries,
          harness: builderHarness,
          ...(input.promptSuffix ? { promptSuffix: input.promptSuffix } : {}),
          ...(reuseNote ? { reuseNote } : {}),
        });
        entry.launched = true;
        launchEntries.push(entry);
      } catch (error) {
        const reason = `Failed to prepare worker worktree: ${errorMessage(error)}`;
        const failed: WorkerOutcome = {
          task: entry.task,
          ok: false,
          commits: [],
          reason,
          failureHash: hashText(reason, entry.worktreePath),
        };
        outcomeById.set(entry.task.id, failed);
        await emitEvent(taskTelemetry(entry.task), "attempt.start", {
          ...attemptRoleFields(builderIdentity),
          timeoutSec,
        });
        await emitWorkerTelemetry(taskTelemetry(entry.task), failed, 0, builderIdentity);
      }
    }

    const launched = await runWorkers(launchEntries, effectiveDeps, effectiveWorkers, (entry) =>
      launchWorker(entry, {
        repoRoot,
        harness: builderHarness,
        model,
        ...(provider === undefined ? {} : { provider }),
        baseSha: preWaveSha,
        timeoutSec,
        config,
        budget: tasksJson.budget,
        mcpConfigDir: workerMcpConfigDir(mcpConfigDir, entry.task.id),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        telemetry: taskTelemetry(entry.task),
        ...(claudeTelemetry ? { claudeTelemetry } : {}),
      })
    );
    for (const outcome of launched) {
      outcomeById.set(outcome.task.id, outcome);
    }
    if (direct) {
      loopsyncTip = await currentHeadSha(candidatePath);
    }
    // Keep every worker's commits on a ref before the candidate can be reset.
    for (const entry of launchEntries) {
      try {
        await saveWorkerRef(repoRoot, runId, entry, preWaveSha);
      } catch (error) {
        warnings.push(`Could not save worker commits of ${entry.branch}: ${errorMessage(error)}`);
      }
    }

    // Integrate successful workers in task-id order.
    const ordered = [...outcomeById.values()].sort((left, right) =>
      left.task.id.localeCompare(right.task.id, undefined, { numeric: true })
    );
    for (const outcome of ordered) {
      if (!outcome.ok) {
        continue;
      }
      if (direct) {
        // The worker's commits are already on the candidate branch.
        outcomeById.set(outcome.task.id, { ...outcome, commitSha: loopsyncTip });
        continue;
      }
      const integratedOutcome = await integrateOutcome(outcome, candidatePath);
      outcomeById.set(integratedOutcome.task.id, integratedOutcome);
      if (inPlace) {
        loopsyncTip = await currentHeadSha(candidatePath);
      }
    }

    const finalOutcomes = runnable
      .map((task) => outcomeById.get(task.id))
      .filter((outcome): outcome is WorkerOutcome => outcome !== undefined);
    const failures = finalOutcomes.filter((outcome) => !outcome.ok);

    // Workers share the linked dependency directory, so a lockfile change can make it stale.
    for (const outcome of finalOutcomes) {
      for (const warning of outcome.warnings ?? []) {
        if (!warnings.includes(warning)) {
          warnings.push(warning);
        }
      }
      for (const changedPath of outcome.changedPaths ?? []) {
        if (!matchesGlob(changedPath, config.guards.lockfiles)) {
          continue;
        }
        const warning =
          `Task ${outcome.task.id} changed ${changedPath}; ` +
          "the shared linked dependency directory may be stale.";
        if (!warnings.includes(warning)) {
          warnings.push(warning);
        }
      }
    }

    if (failures.length === 0) {
      let verifyResult: VerifyResult;
      try {
        verifyResult = await runVerify(
          { runId, wave, mode: "quick" },
          { repoRoot, cwd: candidatePath }
        );
      } catch (error) {
        await rollbackCandidate();
        await writeRunState(repoRoot, runId, {
          ...state,
          startedAt,
          status: "failed",
          updatedAt: new Date().toISOString(),
        });
        throw error;
      }
      verifySummary = {
        passed: verifyResult.passed,
        sha: verifyResult.sha,
        receiptPath: verifyResult.receiptPath,
      };

      if (verifyResult.passed) {
        const commitById = new Map(
          finalOutcomes.map((outcome) => [outcome.task.id, outcome.commitSha ?? null])
        );
        tasksAfter = applySavedRefs(
          {
            ...tasksJson,
            currentWave: wave + 1,
            tasks: tasksJson.tasks.map((task) =>
              commitById.has(task.id)
                ? { ...task, status: "completed", commitSha: commitById.get(task.id) ?? null }
                : task
            ),
          },
          workerEntries,
          outcomeById,
          false
        );
        await writeTasks(repoRoot, runId, tasksAfter);
        await writeRunState(repoRoot, runId, {
          ...state,
          startedAt,
          status: "verified",
          currentWave: tasksAfter.currentWave,
          updatedAt: new Date().toISOString(),
        });
        action = "advanced";
        passed = true;
      } else {
        await rollbackCandidate();
        const receipt = await readReceipt(repoRoot, runId, verifyResult.sha);
        const verifiedTelemetry = childTelemetryContext(waveTelemetry, { gitSha: verifyResult.sha });
        if (receipt) {
          await writeVerifyFailureLog(repoRoot, runId, wave, receipt, verifiedTelemetry);
        }
        const failureHash = receipt ? receiptFailureHash(receipt) : hashText(verifyResult.sha, candidatePath);
        const applied = applyFailures(
          tasksJson,
          runnable.map((task) => ({ taskId: task.id, failureHash })),
          config
        );
        await emitFailureDecisions(
          verifiedTelemetry,
          applied.decisions,
          config.circuitBreakers.maxWaveRetries
        );
        tasksAfter = applySavedRefs(applied.tasks, workerEntries, outcomeById, true);
        await writeTasks(repoRoot, runId, tasksAfter);
        await writeRunState(repoRoot, runId, {
          ...state,
          startedAt,
          status: "failed",
          currentWave: tasksAfter.currentWave,
          updatedAt: new Date().toISOString(),
        });
        if (applied.aborted) {
          action = "aborted";
          abortReason = applied.abortReason;
        }
      }
    } else {
      // A partially integrated candidate is never verified; restore the pre-wave state.
      await rollbackCandidate();
      const records: FailureRecord[] = failures.map((outcome) => ({
        taskId: outcome.task.id,
        failureHash: outcome.failureHash ?? hashText(outcome.reason ?? "unknown", candidatePath),
      }));
      const applied = applyFailures(tasksJson, records, config);
      await emitFailureDecisions(
        waveTelemetry,
        applied.decisions,
        config.circuitBreakers.maxWaveRetries
      );
      tasksAfter = applySavedRefs(applied.tasks, workerEntries, outcomeById, true);
      await writeTasks(repoRoot, runId, tasksAfter);
      await writeRunState(repoRoot, runId, {
        ...state,
        startedAt,
        status: "failed",
        currentWave: tasksAfter.currentWave,
        updatedAt: new Date().toISOString(),
      });
      if (applied.aborted) {
        action = "aborted";
        abortReason = applied.abortReason;
      }
    }
  } catch (error) {
    // Keep durable state truthful when an unexpected error escapes (for example a git failure).
    try {
      await writeRunState(repoRoot, runId, {
        ...state,
        startedAt,
        status: "failed",
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // The original error is more useful than a secondary state-write error.
    }
    await closeReceiver();
    await emitEvent(waveTelemetry, "wave.end", {
      harness: builderHarness,
      model: model ?? null,
      taskIds: runnable.map((task) => task.id),
      status: "error",
      passed: false,
      errorName: error instanceof Error ? error.name : "Error",
      durationMs: Date.now() - waveStartedAt,
      ...(claudeTelemetry ? { exportErrors } : {}),
    });
    throw error;
  } finally {
    await closeReceiver();
    // A direct worker ran in the candidate; its worktree and branch are the user's.
    await cleanupWorkers(
      repoRoot,
      workerEntries.filter((entry) => !entry.direct),
      warnings,
      { runId, baseSha: preWaveSha }
    );
    await writeExecutionMd(repoRoot, runId, tasksAfter);
  }

  const taskResults: WaveTaskOutcome[] = runnable.map((task) => {
    const updated = tasksAfter.tasks.find((candidate) => candidate.id === task.id);
    const outcome = outcomeById.get(task.id);
    let status: WaveTaskStatus = "failed";
    let reason = outcome?.reason;
    if (updated?.status === "completed") {
      status = "completed";
      reason = undefined;
    } else if (updated?.status === "blocked") {
      status = "blocked";
    } else if (verifySummary && !verifySummary.passed) {
      // Every worker succeeded, but the integrated candidate failed verification.
      status = "failed";
    } else if (outcome?.ok) {
      status = "skipped";
      reason = "Discarded because another task in this wave failed";
    }
    const failureHash =
      status === "failed" || status === "blocked"
        ? (outcome?.failureHash ?? updated?.failureHashes[updated.failureHashes.length - 1])
        : undefined;
    return {
      taskId: task.id,
      status,
      ...(reason ? { reason } : {}),
      ...(updated?.commitSha ? { commitSha: updated.commitSha } : {}),
      ...(failureHash ? { failureHash } : {}),
    };
  });

  const counts: Record<WaveTaskStatus, number> = { completed: 0, failed: 0, blocked: 0, skipped: 0 };
  for (const task of taskResults) {
    counts[task.status] += 1;
  }
  await emitEvent(
    verifySummary ? childTelemetryContext(waveTelemetry, { gitSha: verifySummary.sha }) : waveTelemetry,
    "wave.end",
    {
      harness: builderHarness,
      model: model ?? null,
      taskIds: runnable.map((task) => task.id),
      status: action,
      passed,
      counts,
      durationMs: Date.now() - waveStartedAt,
      ...(abortReason ? { abortReason } : {}),
      ...(claudeTelemetry ? { exportErrors } : {}),
    }
  );

  return {
    ...baseResult,
    wave,
    plan: [],
    tasks: taskResults,
    integrated: taskResults.filter((task) => task.status === "completed").map((task) => task.taskId),
    verify: verifySummary,
    currentWave: tasksAfter.currentWave,
    passed,
    action,
    ...(abortReason ? { abortReason } : {}),
    warnings,
  };
}

export const waveAction = defineAction({
  name: "wave",
  description:
    "Run one wave: fan out pending tasks to harness workers, integrate successful work, and verify the candidate.",
  inputSchema: waveInputSchema,
  handler: (input, ctx) => executeWave(waveInputSchema.parse(input), ctx),
});
