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
import { defineAction } from "./define-action.js";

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
