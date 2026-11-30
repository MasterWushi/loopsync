import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
import {
  appendJudgeEval,
  buildEvidenceBundle,
  combineWithTier1,
  minimumConfidence,
  OpenAICompatibleJudge,
  parseAcceptanceCriteria,
  type AcceptanceCriterion,
  type JudgeResult,
} from "../verify/judge.js";
import { runTier2, redactUrl } from "../verify/tier2.js";
import { runTier1Check, type CommandResult } from "../verify/tier1.js";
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

export const verifyInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    baseBranch: z.string().min(1).optional(),
    driftRef: z.string().min(1).optional(),
    skipDrift: z.boolean().optional(),
    /** Wave number, recorded on the receipt when verification runs from `wave`. */
    wave: z.number().int().nonnegative().optional(),
  })
  .strict();

export interface VerifyResult {
  runId: string;
  sha: string;
  baseSha: string | null;
  passed: boolean;
  drift: VerificationReceipt["drift"];
  guard: DiffGuardResult | null;
  tier1: VerificationReceipt["tier1"];
  tier3?: VerificationReceipt["tier3"];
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
      maxDiffFiles: config.guards.maxDiffFiles,
      maxDiffLines: config.guards.maxDiffLines,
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
    for (const check of detected.checks) {
      const result = await runTier1Check(
        check,
        cwd,
        logDir,
        config.circuitBreakers.toolOutputMaxChars,
        { config }
      );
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

  let tier3: VerificationReceipt["tier3"];
  let judgeResult: JudgeResult | null = null;
  const tier3Config = config.verification.tier3;
  if (tier3Config.enabled) {
    const startedAt = Date.now();
    const specPath = join(runDirectory(repoRoot, effectiveRunId), "SPEC.md");
    try {
      let specMarkdown: string | null = null;
      try {
        specMarkdown = await readFile(specPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      const criteria: AcceptanceCriterion[] = specMarkdown
        ? parseAcceptanceCriteria(specMarkdown)
        : [];
      if (!specMarkdown) {
        judgeResult = {
          overallVerdict: "skipped",
          mode: tier3Config.mode,
          model: tier3Config.model ?? "",
          verdicts: [],
          latencyMs: 0,
          estimatedCostUsd: 0,
          reason: `No SPEC.md at ${specPath}`,
        };
      } else if (criteria.length === 0) {
        judgeResult = {
          overallVerdict: "skipped",
          mode: tier3Config.mode,
          model: tier3Config.model ?? "",
          verdicts: [],
          latencyMs: 0,
          estimatedCostUsd: 0,
          reason: `No acceptance criteria found in ${specPath}`,
        };
      } else {
        const bundle = await buildEvidenceBundle({
          repoRoot,
          runId: effectiveRunId,
          commitSha: sha,
          baseRef: baseSha,
          criteria,
          tier1Results: tier1,
          ...(tier2 ? { tier2 } : {}),
        });
        judgeResult = await new OpenAICompatibleJudge({ config: tier3Config }).judge(bundle);
      }
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      judgeResult = {
        overallVerdict: "skipped",
        mode: tier3Config.mode,
        model: tier3Config.model ?? "",
        verdicts: [],
        latencyMs: Math.max(0, Date.now() - startedAt),
        estimatedCostUsd: 0,
        reason: `Tier 3 judge error: ${message}`,
      };
    }

    const gateReason =
      tier3Config.mode === "gated" && judgeResult.overallVerdict !== "pass"
        ? `Gated Tier 3 verdict is ${judgeResult.overallVerdict}` +
          (judgeResult.reason ? `: ${judgeResult.reason}` : "")
        : judgeResult.reason;
    tier3 = {
      mode: judgeResult.mode,
      model: judgeResult.model,
      overallVerdict: judgeResult.overallVerdict,
      verdicts: judgeResult.verdicts,
      latencyMs: judgeResult.latencyMs,
      estimatedCostUsd: judgeResult.estimatedCostUsd,
      ...(gateReason ? { reason: gateReason } : {}),
    };

    try {
      await appendJudgeEval(repoRoot, tier3Config.evalLogPath, {
        timestamp: new Date().toISOString(),
        runId: effectiveRunId,
        commitSha: sha,
        mode: judgeResult.mode,
        model: judgeResult.model,
        judgeVerdict: judgeResult.overallVerdict,
        confidence: minimumConfidence(judgeResult.verdicts),
        latencyMs: judgeResult.latencyMs,
        estimatedCostUsd: judgeResult.estimatedCostUsd,
        tier1Outcome: requiredOk ? "pass" : "fail",
        ciOutcome: null,
        humanPrOutcome: null,
      });
    } catch {
      // Calibration logging must never fail verification.
    }
  }

  const tier3GateOk =
    !tier3Config.enabled ||
    tier3Config.mode === "shadow" ||
    (judgeResult !== null && combineWithTier1(requiredOk, judgeResult));
  const passed =
    requiredOk &&
    drift.status !== "conflicted" &&
    (guard?.ok ?? true) &&
    tier2?.status !== "failed" &&
    tier3GateOk;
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
    ...(tier3 ? { tier3 } : {}),
    ...(guard ? { guard } : {}),
    ...(baseSha ? { baseSha } : {}),
  };
  const writtenReceiptPath = await writeReceipt(repoRoot, effectiveRunId, receipt);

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
    ...(tier3 ? { tier3 } : {}),
    receiptPath: writtenReceiptPath,
  };
}

export const verifyAction = defineAction({
  name: "verify",
  description:
    "Run Tier 1 checks, drift and protected-path guards, then write a receipt bound to HEAD.",
  inputSchema: verifyInputSchema,
  handler: (input, ctx) => runVerify(input, ctx),
});
