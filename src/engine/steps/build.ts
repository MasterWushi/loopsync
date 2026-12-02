import type { LoopsyncConfig } from "../../adapters/detector.js";
import { buildWorkerCommitMessage } from "../../git/commit-message.js";
import { gitOutput } from "../../git/drift.js";
import {
  assertInsideWorktree,
  createRefNoOverwrite,
  workerRefName,
} from "../../git/worktree.js";
import { matchesGlob } from "../../guards/circuit-breaker.js";
import { getHarness, type HarnessName } from "../../harnesses/index.js";
import { pruneTools } from "../../harnesses/tool-pruner.js";
import type { HarnessResult } from "../../harnesses/types.js";
import type { TasksJson } from "../../state/store.js";
import { emitEvent, emitRedaction, type TelemetryContext } from "../../telemetry/index.js";
import { parseWorkerReport } from "../envelopes.js";
import {
  launchWithFallback,
  type FallbackAttempt,
  type LaunchCandidate,
} from "../fallback.js";
import { hashText } from "../repair.js";
import type {
  AttemptIdentity,
  ClaudeWorkerTelemetry,
  GuardTrip,
  WorkerEntry,
  WorkerOutcome,
} from "../types.js";
import {
  attemptIdentity,
  attemptRoleFields,
  errorMessage,
  gitIdentityArgs,
  porcelainPaths,
  prepareClaudeTelemetry,
  recordClaudeAttempt,
  splitLines,
  tail,
} from "../util.js";

export async function remoteBranchRefs(repoRoot: string, branch: string): Promise<string> {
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

/**
 * Keep a worker branch's commits (those after `baseSha`) at
 * `refs/loopsync/<runId>/<taskId>/a<attempt>` so deleting the branch never loses them.
 * Returns the ref, or null when the branch is missing or has no commits.
 */
export async function saveWorkerRef(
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
export async function reuseSavedCommits(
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

export async function launchWorker(
  entry: WorkerEntry,
  options: {
    repoRoot: string;
    harness: HarnessName;
    /** Resolved builder model and optional provider, passed to the harness launch. */
    model: string;
    provider?: string;
    /**
     * Ordered builder launch candidates from prepare (primary role plus its fallbacks).
     * Absent keeps the old single harness/model/provider behavior.
     */
    candidates?: LaunchCandidate[];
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

export async function emitWorkerTelemetry(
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

/**
 * Warning for a launch that moved past its first candidate, or undefined when the primary
 * candidate ran. A task failure on a fallback still counts as a fallback.
 */
export function builderFallbackWarning(attempts: FallbackAttempt[]): string | undefined {
  if (attempts.length < 2) {
    return undefined;
  }
  const winner = attempts[attempts.length - 1];
  const reasons = attempts
    .slice(0, -1)
    .map(
      (attempt) =>
        `${attempt.candidate.harness}/${attempt.candidate.model}: ${
          attempt.reason ?? attempt.outcome
        }`
    )
    .join("; ");
  return `Builder fell back to ${winner.candidate.harness}/${winner.candidate.model} after: ${reasons}`;
}

async function runWorkerAttempt(
  entry: WorkerEntry,
  options: Parameters<typeof launchWorker>[1]
): Promise<WorkerOutcome & { result?: HarnessResult }> {
  const pruned = await pruneTools({
    task: { id: entry.task.id, title: entry.task.title },
    phase: "work",
    config: options.config.harness.toolPruning,
    cwd: entry.worktreePath,
  });
  const telemetryLaunch = options.claudeTelemetry
    ? await prepareClaudeTelemetry(options.claudeTelemetry, options.telemetry, entry.task.id)
    : {};
  const candidates: LaunchCandidate[] =
    options.candidates !== undefined && options.candidates.length > 0
      ? options.candidates
      : [
          {
            harness: options.harness,
            model: options.model,
            ...(options.provider === undefined ? {} : { provider: options.provider }),
          },
        ];
  let launched: {
    result: HarnessResult;
    candidate: LaunchCandidate;
    attempts: FallbackAttempt[];
  };
  try {
    launched = await launchWithFallback(candidates, (candidate) =>
      getHarness(candidate.harness).launch({
        // Claude telemetry env and hooks are Claude-only; a pi/codex fallback must not see them.
        ...(candidate.harness === "claude" ? telemetryLaunch : {}),
        cwd: entry.worktreePath,
        prompt: entry.prompt,
        mode: "work",
        maxBudgetUsd: options.budget.maxRunUsd,
        timeoutSec: options.timeoutSec,
        mcpConfigDir: options.mcpConfigDir,
        logPath: entry.logPath,
        inheritUserSettings: options.config.harness.inheritUserSettings,
        extraAllowedTools: pruned.tools,
        extraMcpServers: pruned.servers,
        model: candidate.model,
        ...(candidate.provider === undefined ? {} : { provider: candidate.provider }),
        ...(candidate.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: candidate.reasoningEffort }),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    );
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
  const { result, candidate, attempts } = launched;
  if (options.claudeTelemetry && candidate.harness === "claude") {
    await recordClaudeAttempt(
      options.claudeTelemetry,
      options.telemetry,
      entry.task.id,
      result,
      {
        harness: "claude",
        model: candidate.model,
        ...(candidate.provider === undefined ? {} : { provider: candidate.provider }),
      },
      telemetryLaunch.telemetryEnv
    );
  }
  const outcome = await inspectWorker(entry, result, options);
  const warnings = [...pruned.warnings];
  const fellBack = builderFallbackWarning(attempts);
  if (fellBack !== undefined) {
    warnings.push(fellBack);
  }
  return warnings.length
    ? { ...outcome, warnings, result }
    : { ...outcome, result };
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
