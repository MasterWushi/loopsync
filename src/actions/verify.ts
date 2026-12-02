import { z } from "zod";
import { defineAction, type ActionContext } from "./define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, detectProject, loadLoopsyncConfig } from "../adapters/detector.js";
import {
  createAdapterContext,
  loadProjectAdapter,
  runProjectAdapter,
} from "../adapters/plugin-loader.js";
import { resolveDefaultBranch } from "../git/default-branch.js";
import { checkDrift, currentHeadSha, gitOutput, refExists } from "../git/drift.js";
import { assertInsideWorktree } from "../git/worktree.js";
import { checkDiffGuard, redactSecrets, type DiffGuardResult } from "../guards/circuit-breaker.js";
import { applyBaselineToResults, readBaselineFile, resolveBaselinePath } from "../verify/baseline.js";
import { runTier2, redactUrl } from "../verify/tier2.js";
import { runTier1Check, type CommandResult } from "../verify/tier1.js";
import {
  listChangedFiles,
  planCheck,
  quickFallbackReason,
  type FullReason,
  type VerifyMode,
} from "../verify/quick.js";
import {
  logsDir,
  readRunState,
  readTasks,
  runDirectory,
  writeExecutionMd,
  writeReceipt,
  writeRunState,
  type RunState,
  type VerificationReceipt,
} from "../state/store.js";
import {
  createTelemetryContext,
  emitEvent,
  emitRedaction,
  type TelemetryContext,
} from "../telemetry/index.js";

const PROTECTED_VIOLATION = "Protected path modified: ";

/** Emit `guard.trip` for drift and diff-guard violations. Never throws. */
async function emitVerifyGuardTrips(
  telemetry: TelemetryContext,
  drift: VerificationReceipt["drift"],
  guard: DiffGuardResult | null
): Promise<void> {
  if (drift.status === "conflicted") {
    await emitEvent(telemetry, "guard.trip", {
      guard: "drift",
      paths: drift.conflictedFiles,
      targetRef: drift.targetRef,
    });
  }
  if (!guard || guard.ok) return;
  const protectedPaths = guard.violations
    .filter((violation) => violation.startsWith(PROTECTED_VIOLATION))
    .map((violation) => violation.slice(PROTECTED_VIOLATION.length));
  if (protectedPaths.length > 0) {
    await emitEvent(telemetry, "guard.trip", { guard: "protected_path", paths: protectedPaths });
  }
}

export const verifyInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    baseBranch: z.string().min(1).optional(),
    driftRef: z.string().min(1).optional(),
    skipDrift: z.boolean().optional(),
    /** Wave number, recorded on the receipt when verification runs from `wave`. */
    wave: z.number().int().nonnegative().optional(),
    /**
     * "quick" runs each check's `quick` command on the changed files when it is safe.
     * The action defaults to "full", or "quick" inside a worker (LOOPSYNC_WORKER=1).
     */
    mode: z.enum(["quick", "full"]).optional(),
  })
  .strict();

/** The verify action's mode: explicit input, else "quick" in a worker process, else "full". */
export function resolveVerifyMode(
  mode: VerifyMode | undefined,
  env: NodeJS.ProcessEnv = process.env
): VerifyMode {
  return mode ?? (env.LOOPSYNC_WORKER === "1" ? "quick" : "full");
}

export interface VerifyResult {
  runId: string;
  sha: string;
  baseSha: string | null;
  passed: boolean;
  drift: VerificationReceipt["drift"];
  guard: DiffGuardResult | null;
  tier1: VerificationReceipt["tier1"];
  receiptPath: string;
}

const AD_HOC_RUN_ID = "adhoc";

export type VerifyInput = z.infer<typeof verifyInputSchema>;

export interface RunVerifyOptions {
  /**
   * Exact paths exempt from the protected-path guard. Internal only (never in the
   * input schema): `init` uses it for the files it wrote in the same run.
   */
  exemptProtectedPaths?: readonly string[];
}

/**
 * Core verification routine, shared by the `verify` action and the `wave` action.
 * Writes a receipt, updates run state when a run id is present, and refreshes EXECUTION.md.
 */
export async function runVerify(
  input: VerifyInput,
  ctx: ActionContext,
  options: RunVerifyOptions = {}
): Promise<VerifyResult> {
  const runId = input.runId ?? ctx.runId;
  const effectiveRunId = runId ?? AD_HOC_RUN_ID;
  const repoRoot = ctx.repoRoot;

  let cwd = ctx.cwd ?? repoRoot;
  let state: RunState | null = null;
  if (runId) {
    try {
      state = await readRunState(repoRoot, runId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `Run ${runId} not found under ${runDirectory(repoRoot, runId)} (state.json missing).`
        );
      }
      throw error;
    }
    if (!state.worktreePath) {
      throw new Error(`Run ${runId} has no worktreePath in state.json`);
    }
    cwd = state.worktreePath;
    await assertInsideWorktree(cwd, state.worktreePath);
  }

  const loadedConfig =
    (await loadLoopsyncConfig(cwd)) ??
    (cwd !== repoRoot ? await loadLoopsyncConfig(repoRoot) : null);
  const config = loadedConfig ?? DEFAULT_LOOPSYNC_CONFIG;
  const detected = await detectProject(cwd);
  const sha = await currentHeadSha(cwd);
  const telemetry = createTelemetryContext({
    repoRoot,
    runId: effectiveRunId,
    config: config.telemetry,
    gitSha: sha,
    ...(input.wave !== undefined ? { wave: input.wave } : {}),
  });
  const baseBranch =
    input.baseBranch ??
    state?.baseBranch ??
    (await resolveDefaultBranch(cwd, loadedConfig?.project.defaultBranch));
  const localBaseRef = baseBranch.startsWith("origin/")
    ? baseBranch.slice("origin/".length)
    : baseBranch;
  const driftCandidates = input.driftRef
    ? [input.driftRef]
    : [`origin/${localBaseRef}`, localBaseRef];
  let targetRef = driftCandidates[0];
  let driftRefFound = false;
  for (const candidate of driftCandidates) {
    if (await refExists(cwd, candidate)) {
      targetRef = candidate;
      driftRefFound = true;
      break;
    }
  }

  let baseSha = input.baseSha ?? state?.baseSha ?? "";
  if (!baseSha) {
    for (const candidate of [`origin/${localBaseRef}`, localBaseRef]) {
      if (await refExists(cwd, candidate)) {
        baseSha = (await gitOutput(cwd, ["rev-parse", candidate])).trim();
        break;
      }
    }
  }

  let drift: VerificationReceipt["drift"];
  if (input.skipDrift) {
    drift = { status: "skipped", targetRef, conflictedFiles: [], reason: "Skipped by request" };
  } else if (!driftRefFound) {
    drift = {
      status: "skipped",
      targetRef,
      conflictedFiles: [],
      reason: `Ref ${targetRef} not found; fetch the base branch or pass --drift-ref`,
    };
  } else {
    const report = await checkDrift(cwd, targetRef);
    drift = {
      status: report.status,
      targetRef,
      conflictedFiles: report.conflictedFiles,
      ...(report.treeOid ? { treeOid: report.treeOid } : {}),
    };
  }

  let guard: DiffGuardResult | null = null;
  if (baseSha) {
    guard = await checkDiffGuard(cwd, {
      baseSha,
      protectedPaths: config.guards.protectedPaths,
      exemptPaths: options.exemptProtectedPaths,
    });
  }

  const tier1: VerificationReceipt["tier1"] = [];
  const requiredResults: CommandResult[] = [];
  const logDir = logsDir(repoRoot, effectiveRunId);
  if (config.project.adapter) {
    // An adapter replaces config verification.tier1 for the whole run.
    const adapter = await loadProjectAdapter(repoRoot, config.project.adapter);
    const adapterContext = await createAdapterContext({
      worktreePath: cwd,
      baseSha,
      headSha: sha,
      artifactDir: logDir,
    });
    const results = await runProjectAdapter(adapter, adapterContext);
    tier1.push(...results);
    requiredResults.push(...results);
  } else {
    // runVerify itself defaults to full; only the verify action applies the worker default.
    const mode: VerifyMode = input.mode ?? "full";
    let changedFiles: string[] = [];
    let fallback: FullReason | null = null;
    if (mode === "quick" && detected.checks.some((check) => check.quick)) {
      changedFiles = await listChangedFiles(cwd, baseSha);
      fallback = await quickFallbackReason({
        cwd,
        changedFiles,
        fullSuitePatterns: config.verification.quickFullSuitePatterns,
      });
    }
    for (const check of detected.checks) {
      let redactions = 0;
      const plan = planCheck(check, mode, changedFiles, fallback);
      const ran = await runTier1Check(
        { ...check, cmd: plan.cmd },
        cwd,
        logDir,
        config.circuitBreakers.toolOutputMaxChars,
        {
          config,
          retries: config.verification.tier1Retries,
          onRedaction: (count) => {
            // One call per run of the check; reruns write their own logs.
            redactions += count;
          },
        }
      );
      const result: CommandResult = {
        ...ran,
        mode: plan.mode,
        ...(plan.changedFileCount !== undefined ? { changedFileCount: plan.changedFileCount } : {}),
        ...(plan.fullReason ? { fullReason: plan.fullReason } : {}),
      };
      await emitRedaction(telemetry, `verify.log.${check.id}`, redactions);
      tier1.push(result);
      if (check.required) {
        requiredResults.push(result);
      }
    }
  }

  const baseline = await readBaselineFile(
    resolveBaselinePath(repoRoot, config.project.baselinePath)
  );
  await applyBaselineToResults(tier1, baseline, cwd);
  const requiredIds = config.project.adapter
    ? null
    : new Set(detected.checks.filter((check) => check.required).map((check) => check.id));
  for (const result of tier1) {
    await emitEvent(telemetry, "verify.check", {
      checkId: result.id,
      required: requiredIds ? requiredIds.has(result.id) : true,
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      passed: result.passed,
      passedWithBaseline: result.passedWithBaseline,
      failureHash: result.failureHash ?? null,
      // Tier 1 entries are CommandResults; the receipt type does not list the rerun fields.
      attempts: (result as Partial<CommandResult>).attempts ?? [],
      flaky: (result as Partial<CommandResult>).flaky ?? false,
      mode: result.mode ?? "full",
      changedFileCount: result.changedFileCount ?? null,
      fullReason: result.fullReason ?? null,
    });
  }
  await emitVerifyGuardTrips(telemetry, drift, guard);
  const requiredOk = requiredResults.every(
    (result) => result.passed || result.passedWithBaseline
  );

  let tier2: VerificationReceipt["tier2"];
  if (config.verification.tier2.enabled && requiredOk) {
    try {
      tier2 = await runTier2({
        repoRoot,
        runId: effectiveRunId,
        worktreePath: cwd,
        config: config.verification.tier2,
      });
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      tier2 = {
        status: "failed",
        reason: message,
        readyUrl: redactUrl(config.verification.tier2.readyUrl ?? ""),
        durationMs: 0,
        artifacts: [],
        anomalies: [{ severity: "error", source: "tier2", message }],
      };
    }
  }

  const passed =
    requiredOk &&
    drift.status !== "conflicted" &&
    (guard?.ok ?? true) &&
    tier2?.status !== "failed";
  const createdAt = new Date().toISOString();

  if (runId) {
    // EXECUTION.md is only a projection; refresh it from canonical tasks.json.
    await writeExecutionMd(repoRoot, runId, await readTasks(repoRoot, runId));
  }

  const receipt: VerificationReceipt = {
    sha,
    runId: effectiveRunId,
    ...(input.wave !== undefined ? { wave: input.wave } : {}),
    createdAt,
    passed,
    drift,
    tier1,
    ...(tier2 ? { tier2 } : {}),
    ...(guard ? { guard } : {}),
    ...(baseSha ? { baseSha } : {}),
    mode: tier1.some((check) => check.mode === "quick") ? "quick" : "full",
  };
  const writtenReceiptPath = await writeReceipt(repoRoot, effectiveRunId, receipt);
  await emitEvent(telemetry, "receipt.written", { sha, passed });

  if (state && runId) {
    await writeRunState(repoRoot, runId, {
      ...state,
      status: passed ? "verified" : "failed",
      updatedAt: createdAt,
    });
  }

  return {
    runId: effectiveRunId,
    sha,
    baseSha: baseSha || null,
    passed,
    drift,
    guard,
    tier1,
    receiptPath: writtenReceiptPath,
  };
}

export const verifyAction = defineAction({
  name: "verify",
  description:
    "Run Tier 1 checks, drift and protected-path guards, then write a receipt bound to HEAD.",
  inputSchema: verifyInputSchema,
  handler: (input, ctx) => runVerify({ ...input, mode: resolveVerifyMode(input.mode) }, ctx),
});
