// Fixed step graph: prepare → build → integrate → gate → review → receipt.
import { join } from "node:path";
import type { ActionContext } from "../actions/define-action.js";
import { runVerify, type VerifyResult } from "../actions/verify.js";
import { detectProject } from "../adapters/detector.js";
import { currentHeadSha, gitOutput } from "../git/drift.js";
import { setupWorktree } from "../git/worktree-setup.js";
import { createWorktree, removeWorktree } from "../git/worktree.js";
import { matchesGlob } from "../guards/circuit-breaker.js";
import {
  logsDir,
  readReceipt,
  runDirectory,
  writeExecutionMd,
  writeRunState,
  writeTasks,
  type EngineReview,
  type Task,
} from "../state/store.js";
import {
  childTelemetryContext,
  emitEvent,
  type TelemetryContext,
} from "../telemetry/index.js";
import { startTelemetryReceiver, type TelemetryReceiver } from "../telemetry/receiver.js";
import { buildWorkerPrompt } from "./prompt.js";
import {
  applyFailures,
  applySavedRefs,
  emitFailureDecisions,
  hashText,
  receiptFailureHash,
} from "./repair.js";
import {
  emitWorkerTelemetry,
  launchWorker,
  remoteBranchRefs,
  reuseSavedCommits,
  runWorkers,
  saveWorkerRef,
} from "./steps/build.js";
import { inPlaceRollbackProblem, resetCandidate, writeVerifyFailureLog } from "./steps/gate.js";
import { integrateOutcome } from "./steps/integrate.js";
import { prepareWave } from "./steps/prepare.js";
import { cleanupWorkers } from "./steps/receipt.js";
import { runReviewStep, type ReviewStepInput } from "./steps/review.js";
import type {
  ClaudeWorkerTelemetry,
  FailureRecord,
  WaveDeps,
  WaveInput,
  WaveResult,
  WaveTaskOutcome,
  WaveTaskStatus,
  WaveVerifySummary,
  WorkerEntry,
  WorkerOutcome,
} from "./types.js";
import {
  DEFAULT_WAVE_DEPS,
  assertSafeTaskId,
  attemptRoleFields,
  errorMessage,
  workerMcpConfigDir,
} from "./util.js";

/**
 * Run the review step and turn a thrown contract break into an `error` verdict, so review
 * failure handling never escapes the wave graph.
 */
async function runReviewSafely(input: ReviewStepInput): Promise<EngineReview> {
  try {
    return await runReviewStep(input);
  } catch (error) {
    return {
      mode: input.mode,
      verdict: "error",
      sha: input.sha,
      criteria: [],
      summary: `Review failed: ${errorMessage(error)}`,
      reviewedAt: new Date().toISOString(),
    };
  }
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
  const prepared = await prepareWave(input, ctx, deps);
  if (prepared.kind === "done") {
    return prepared.result;
  }
  const {
    runId,
    repoRoot,
    tasksJson,
    state,
    candidatePath,
    inPlace,
    candidateBranch,
    preWaveSha,
    config,
    effectiveDeps,
    capped,
    builderCandidates,
    reviewerRole,
    builderIdentity,
    builderHarness,
    model,
    provider,
    waveTelemetry,
    claudeTelemetryOn,
    telemetryContent,
    effectiveWorkers,
    baseResult,
    wave,
    runnable,
    startedAt,
    mcpConfigDir,
    timeoutSec,
    workerEntries,
    direct,
  } = prepared.ctx;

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
  let engineReview: EngineReview | undefined;
  // Set when a gated review does not approve: the candidate is rolled back and the wave fails.
  let reviewFailureReason: string | undefined;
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
        candidates: builderCandidates,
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
        const reviewMode = config.review.mode;
        if (reviewMode !== "off") {
          const reviewTelemetry = childTelemetryContext(waveTelemetry, {
            gitSha: verifyResult.sha,
          });
          const review = await runReviewSafely({
            repoRoot,
            runId,
            wave,
            mode: reviewMode,
            role: reviewerRole,
            // The review covers the whole run, so it diffs from the run's base commit.
            baseSha: state.baseSha,
            sha: verifyResult.sha,
            tasks: tasksJson.tasks.filter((task) => task.wave === wave),
            timeoutMs: tasksJson.budget.maxTaskWallClockSec * 1000,
            logPath: join(logsDir(repoRoot, runId), `review-w${wave}.log`),
          });
          engineReview = review;
          const criteriaPassed = review.criteria.filter(
            (criterion) => criterion.verdict === "pass"
          ).length;
          await emitEvent(reviewTelemetry, "review.verdict", {
            mode: review.mode,
            verdict: review.verdict,
            sha: review.sha,
            harness: review.harness ?? null,
            model: review.model ?? null,
            summary: review.summary,
            criteriaTotal: review.criteria.length,
            criteriaPassed,
            criteriaFailed: review.criteria.length - criteriaPassed,
          });
          if (reviewMode === "gated" && review.verdict !== "approve") {
            reviewFailureReason = `review: ${review.verdict}: ${review.summary}`;
          } else if (
            reviewMode === "shadow" &&
            review.verdict !== "approve" &&
            review.verdict !== "skipped"
          ) {
            warnings.push(`Review verdict ${review.verdict}: ${review.summary}`);
          }
        }

        if (reviewFailureReason !== undefined) {
          // Gated review did not approve: discard the candidate and fail this wave's tasks.
          await rollbackCandidate();
          const failureHash = hashText(reviewFailureReason, candidatePath);
          const applied = applyFailures(
            tasksJson,
            runnable.map((task) => ({ taskId: task.id, failureHash })),
            config
          );
          await emitFailureDecisions(
            childTelemetryContext(waveTelemetry, { gitSha: verifyResult.sha }),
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
            ...(engineReview ? { engineReview } : {}),
            updatedAt: new Date().toISOString(),
          });
          if (applied.aborted) {
            action = "aborted";
            abortReason = applied.abortReason;
          }
        } else {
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
            ...(engineReview ? { engineReview } : {}),
            updatedAt: new Date().toISOString(),
          });
          action = "advanced";
          passed = true;
        }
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
    } else if (reviewFailureReason !== undefined) {
      // Gated review blocked: every task in this wave is failed with the review reason.
      status = "failed";
      reason = reviewFailureReason;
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
    ...(engineReview ? { review: engineReview } : {}),
    currentWave: tasksAfter.currentWave,
    passed,
    action,
    ...(abortReason ? { abortReason } : {}),
    warnings,
  };
}
