// Prepare step: validate the run and candidate worktree, load config, resolve the builder
// role, and either finish early (none/aborted/deadline/planned) or build the wave entries.
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ActionContext } from "../../actions/define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../../adapters/detector.js";
import { applyHarnessCapabilities, resolveBuilderRole } from "../../config/builder-role.js";
import { parseRoleArgs } from "../../config/role-args.js";
import { resolveRoles, type RoleConfig } from "../../config/roles.js";
import { currentHeadSha, gitOutput } from "../../git/drift.js";
import { assertInsideWorktree, detectWorktreeLayout } from "../../git/worktree.js";
import { assertNoProtectedOwnedPaths } from "../../guards/circuit-breaker.js";
import { getHarness } from "../../harnesses/index.js";
import { pruneTools } from "../../harnesses/tool-pruner.js";
import { effectiveWorkerCount } from "../../scheduler/ram.js";
import {
  isInPlaceRun,
  logsDir,
  readRunState,
  readTasks,
  runDirectory,
} from "../../state/store.js";
import { childTelemetryContext, createTelemetryContext, emitEvent } from "../../telemetry/index.js";
import type { LaunchCandidate } from "../fallback.js";
import { buildWorkerPrompt } from "../prompt.js";
import type {
  AttemptIdentity,
  PrepareWaveResult,
  WaveDeps,
  WaveInput,
  WavePlanEntry,
  WorkerEntry,
} from "../types.js";
import {
  DEFAULT_WAVE_DEPS,
  assertSafeTaskId,
  claudeTelemetrySettingsPath,
  redactPlannedCommand,
  workerMcpConfigDir,
  workerTimeoutSec,
} from "../util.js";

/** One launch candidate per role identity, carrying only the fields a harness launch needs. */
function toLaunchCandidate(role: RoleConfig): LaunchCandidate {
  return {
    harness: role.harness,
    model: role.model,
    ...(role.provider === undefined ? {} : { provider: role.provider }),
    ...(role.reasoningEffort === undefined ? {} : { reasoningEffort: role.reasoningEffort }),
  };
}

/** Cap a role's `reasoningEffort` for its own harness, collecting any drop warning. */
function capRoleForHarness(role: RoleConfig, warnings: string[]): RoleConfig {
  const capped = applyHarnessCapabilities(role, getHarness(role.harness).capabilities);
  warnings.push(...capped.warnings);
  return capped.role;
}

/**
 * Ordered harness candidates for one builder role: the role itself capped for its harness,
 * then each `fallback` entry capped for its own harness. A fallback keeps the role's requested
 * reasoningEffort so a harness that accepts it still gets it; each harness only sees effort
 * values it declares in its capabilities.
 */
export function builderLaunchCandidates(role: RoleConfig): {
  candidates: LaunchCandidate[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const candidates: LaunchCandidate[] = [toLaunchCandidate(capRoleForHarness(role, warnings))];
  for (const fallback of role.fallback ?? []) {
    const fallbackRole: RoleConfig = {
      ...role,
      harness: fallback.harness,
      model: fallback.model,
    };
    if (fallback.provider === undefined) {
      delete fallbackRole.provider;
    } else {
      fallbackRole.provider = fallback.provider;
    }
    candidates.push(toLaunchCandidate(capRoleForHarness(fallbackRole, warnings)));
  }
  return { candidates, warnings };
}

/**
 * Run the prepare phase of one wave. Early exits (nothing to do, retries exhausted, deadline,
 * dry run) come back as `{ kind: "done" }`; otherwise the ready context holds every value
 * the rest of the graph reads.
 */
export async function prepareWave(
  input: WaveInput,
  ctx: ActionContext,
  deps: WaveDeps = { delay: DEFAULT_WAVE_DEPS.delay }
): Promise<PrepareWaveResult> {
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
  const cliRoles = parseRoleArgs(input.roles ?? []);
  const builder = await resolveBuilderRole({
    ...(config.roles === undefined ? {} : { repoRoles: config.roles }),
    ...(config.harness.model === undefined ? {} : { harnessModel: config.harness.model }),
    cli: cliRoles,
    ...(input.harness === undefined ? {} : { harnessInput: input.harness }),
    env: process.env,
  });
  // The engine review step launches the reviewer role in a separate read-only session. It
  // resolves through the same layers as the builder, minus `harness.model` (builder-only).
  const reviewerRole = (
    await resolveRoles({
      ...(config.roles === undefined ? {} : { repoRoles: config.roles }),
      cli: cliRoles,
      env: process.env,
    })
  ).roles.reviewer;
  const capped = applyHarnessCapabilities(
    builder.role,
    getHarness(builder.role.harness).capabilities
  );
  const launchPlan = builderLaunchCandidates(builder.role);
  for (const warning of launchPlan.warnings) {
    if (!capped.warnings.includes(warning)) {
      capped.warnings.push(warning);
    }
  }
  const builderCandidates = launchPlan.candidates;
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
      kind: "done",
      result: {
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
      },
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
      kind: "done",
      result: {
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
      },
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
      kind: "done",
      result: {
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
      },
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
          extraAllowedTools: pruned.tools,
          extraMcpServers: pruned.servers,
          ...(model ? { model } : {}),
          ...(capped.role.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: capped.role.reasoningEffort }),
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
      kind: "done",
      result: {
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
      },
    };
  }

  return {
    kind: "ready",
    ctx: {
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
      runTelemetry,
      waveTelemetry,
      claudeTelemetryOn,
      telemetryContent,
      effectiveWorkers,
      baseResult,
      wave,
      runnable,
      startedAt,
      deadline,
      mcpConfigDir,
      timeoutSec,
      workerEntries,
      direct,
    },
  };
}
