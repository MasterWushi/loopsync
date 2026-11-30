import { access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { currentBranchName, currentHeadSha } from "../git/drift.js";
import {
  classifyCiFailure,
  fetchFailedRunLog,
  listWorkflowRuns,
  rerunFailedRun,
  type WorkflowRunInfo,
} from "../git/github-feedback.js";
import { assertNonEmptyBranch } from "../git/worktree.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import {
  logsDir,
  readRunState,
  runDirectory,
  writeFileAtomic,
  writeRunState,
  type CiRerunRecord,
  type RunState,
} from "../state/store.js";
import { extractFailures } from "../verify/extractor.js";
import { labelJudgeEvals, resolveEvalLogPath } from "../verify/judge.js";
import { actionTelemetryContext, defineAction } from "./define-action.js";
import { emitEvent, emitOutcome } from "../telemetry/index.js";

export const ciInputSchema = z
  .object({
    runId: z.string().min(1),
    rerunInfra: z.boolean().optional(),
  })
  .strict();

export interface CiRunResult {
  databaseId: number;
  name: string;
  url: string;
  conclusion: string;
  headSha: string;
  classification: "infra" | "code";
  truncated: boolean;
  excerpt: string;
  logPath: string;
}

export interface CiRerunResult {
  databaseId: number;
  status: "rerun" | "skipped" | "error";
  reason?: string;
}

export interface CiResult {
  runId: string;
  branch: string;
  headSha: string;
  rerunInfra: boolean;
  runs: CiRunResult[];
  reruns: CiRerunResult[];
  logDir: string;
}

const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
  "action_required",
]);

async function loadRun(repoRoot: string, runId: string): Promise<RunState> {
  try {
    return await readRunState(repoRoot, runId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Run ${runId} not found under ${runDirectory(repoRoot, runId)}.`);
    }
    throw error;
  }
}

function isFailedRun(run: WorkflowRunInfo): boolean {
  return run.status === "completed" && FAILED_CONCLUSIONS.has(run.conclusion);
}

/**
 * Final CI outcome for one head SHA. A completed failure wins; a pass needs every
 * run on the head to be completed and successful. Pending or mixed conclusions
 * are unknown (null) and never label the eval log.
 */
export function ciOutcomeForHead(
  runs: readonly WorkflowRunInfo[],
  headSha: string
): "pass" | "fail" | null {
  const runsForHead = runs.filter((run) => run.headSha === headSha);
  if (runsForHead.length === 0 || runsForHead.some((run) => run.status !== "completed")) {
    return null;
  }
  if (runsForHead.some((run) => FAILED_CONCLUSIONS.has(run.conclusion))) {
    return "fail";
  }
  return runsForHead.every((run) => run.conclusion === "success") ? "pass" : null;
}

export const ciAction = defineAction({
  name: "ci",
  description:
    "Ingest failed CI logs for the run branch head, classify infra vs code failures, and optionally rerun infra failures once.",
  inputSchema: ciInputSchema,
  async handler(input, ctx): Promise<CiResult> {
    const repoRoot = ctx.repoRoot;
    const state = await loadRun(repoRoot, input.runId);
    const gitCwd = state.worktreePath || ctx.cwd || repoRoot;
    const branch = assertNonEmptyBranch(await currentBranchName(gitCwd), "run branch");
    const headSha = await currentHeadSha(gitCwd);

    const config = (await loadLoopsyncConfig(gitCwd)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const maxChars = config.circuitBreakers.toolOutputMaxChars;
    const logDir = logsDir(repoRoot, input.runId);

    const runsOnBranch = await listWorkflowRuns(gitCwd, branch);
    const failedRuns = runsOnBranch.filter(
      (run) => run.headSha === headSha && isFailedRun(run)
    );

    const runs: CiRunResult[] = [];
    for (const run of failedRuns) {
      const rawLog = await fetchFailedRunLog(gitCwd, run.databaseId);
      const logPath = join(logDir, `ci-${run.databaseId}.log`);
      const redacted = redactSecrets(rawLog);
      await writeFileAtomic(logPath, redacted);
      const extracted = await extractFailures({
        raw: redacted,
        fullLogPath: logPath,
        maxChars,
        config: config.verification.extractor,
      });
      runs.push({
        databaseId: run.databaseId,
        name: run.name,
        url: run.url,
        conclusion: run.conclusion,
        headSha: run.headSha,
        classification: classifyCiFailure(rawLog),
        truncated: extracted.truncated,
        excerpt: extracted.excerpt,
        logPath,
      });
    }

    const reruns: CiRerunResult[] = [];
    if (input.rerunInfra) {
      const ciReruns: CiRerunRecord[] = [...state.ciReruns];
      for (const run of runs) {
        if (run.classification !== "infra") {
          continue;
        }
        if (ciReruns.some((record) => record.databaseId === run.databaseId)) {
          reruns.push({
            databaseId: run.databaseId,
            status: "skipped",
            reason: "already rerun",
          });
          continue;
        }
        try {
          await rerunFailedRun(gitCwd, run.databaseId);
        } catch (error) {
          reruns.push({
            databaseId: run.databaseId,
            status: "error",
            reason: redactSecrets(error instanceof Error ? error.message : String(error)),
          });
          continue;
        }
        ciReruns.push({
          databaseId: run.databaseId,
          requestedAt: new Date().toISOString(),
        });
        await writeRunState(repoRoot, input.runId, {
          ...state,
          ciReruns,
          updatedAt: new Date().toISOString(),
        });
        reruns.push({ databaseId: run.databaseId, status: "rerun" });
      }
    }

    // Telemetry: one `ci.result` event per call; an `outcomes.jsonl` label once CI is final.
    const conclusion = ciOutcomeForHead(runsOnBranch, headSha);
    const telemetry = await actionTelemetryContext(repoRoot, input.runId, { gitSha: headSha });
    const pr = state.prNumber ?? null;
    await emitEvent(telemetry, "ci.result", {
      conclusion: conclusion ?? "pending",
      pr,
      sha: headSha,
      branch,
      runs: runsOnBranch.filter((run) => run.headSha === headSha).length,
      failed: runs.length,
      infra: runs.filter((run) => run.classification === "infra").length,
      reruns: reruns.filter((rerun) => rerun.status === "rerun").length,
    });
    if (conclusion) {
      await emitOutcome(telemetry, "ci", { conclusion, pr, sha: headSha });
    }

    // Tier 3 calibration: a final CI result labels the eval record for this run.
    // Missing config/log, pending CI, and write failures never fail `ci`.
    try {
      const tier3 = config.verification.tier3;
      const evalLogPath = tier3.evalLogPath;
      const evalLogExists =
        tier3.enabled ||
        (await access(resolveEvalLogPath(repoRoot, evalLogPath)).then(
          () => true,
          () => false
        ));
      const outcome = evalLogExists ? ciOutcomeForHead(runsOnBranch, headSha) : null;
      if (outcome) {
        await labelJudgeEvals(repoRoot, evalLogPath, {
          runId: input.runId,
          commitSha: headSha,
          field: "ciOutcome",
          outcome,
        });
      }
    } catch {
      // Calibration labeling must never fail CI ingestion.
    }

    return {
      runId: input.runId,
      branch,
      headSha,
      rerunInfra: input.rerunInfra === true,
      runs,
      reruns,
      logDir,
    };
  },
});
