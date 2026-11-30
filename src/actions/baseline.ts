import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, detectProject, loadLoopsyncConfig } from "../adapters/detector.js";
import { resolveDefaultBranch } from "../git/default-branch.js";
import { gitOutput, refExists } from "../git/drift.js";
import { setupWorktree } from "../git/worktree-setup.js";
import { ensureLoopsyncGitignored } from "../git/worktree.js";
import { writeJsonAtomic } from "../state/store.js";
import {
  collectFailureSignatures,
  resolveBaselinePath,
  type BaselineCheck,
  type BaselineFile,
} from "../verify/baseline.js";
import { runTier1Check } from "../verify/tier1.js";

const execFileAsync = promisify(execFile);

export const baselineInputSchema = z
  .object({
    ref: z.string().min(1).optional(),
  })
  .strict();

export interface BaselineCheckSummary {
  id: string;
  exitCode: number;
  passed: boolean;
  signatures: number;
}

export interface BaselineResult {
  baseRef: string;
  baseSha: string;
  baselinePath: string;
  checks: BaselineCheckSummary[];
}

async function resolveBaseCommit(
  repoRoot: string,
  requested: string | undefined,
  defaultBranch: string
): Promise<{ ref: string; sha: string }> {
  const candidates = requested ? [requested] : [`origin/${defaultBranch}`, defaultBranch];
  for (const candidate of candidates) {
    if (await refExists(repoRoot, candidate)) {
      const sha = (await gitOutput(repoRoot, ["rev-parse", `${candidate}^{commit}`])).trim();
      return { ref: candidate, sha };
    }
  }
  throw new Error(
    `Cannot resolve baseline ref ${candidates.join(" or ")}. ` +
      "Fetch the base branch or pass --ref <ref>."
  );
}

/** Remove the baseline worktree and its admin metadata; never throws. */
async function removeBaselineWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  try {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: repoRoot,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    // Not registered yet (or already removed); the directory cleanup below covers it.
  }
  try {
    await rm(worktreePath, { recursive: true, force: true });
  } catch {
    // Best effort: never mask the original error or a successful baseline run.
  }
  try {
    await execFileAsync("git", ["worktree", "prune"], {
      cwd: repoRoot,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    // Best effort.
  }
}

export const baselineAction = defineAction({
  name: "baseline",
  description:
    "Record Tier 1 failures at a base commit (default: project.defaultBranch) for verify subtraction.",
  inputSchema: baselineInputSchema,
  async handler(input, ctx): Promise<BaselineResult> {
    const repoRoot = ctx.repoRoot;
    const loaded = await loadLoopsyncConfig(repoRoot);
    const config = loaded ?? DEFAULT_LOOPSYNC_CONFIG;
    const { ref, sha } = await resolveBaseCommit(
      repoRoot,
      input.ref,
      await resolveDefaultBranch(repoRoot, loaded?.project.defaultBranch)
    );

    const shortSha = sha.slice(0, 7);
    const worktreePath = join(repoRoot, ".loopsync", "worktrees", `baseline-${shortSha}`);
    const logDir = join(repoRoot, ".loopsync", "logs", "baseline");
    const baselinePath = resolveBaselinePath(repoRoot, config.project.baselinePath);

    await ensureLoopsyncGitignored(repoRoot);
    await mkdir(dirname(worktreePath), { recursive: true });
    await removeBaselineWorktree(repoRoot, worktreePath);

    try {
      await gitOutput(repoRoot, ["worktree", "add", "--detach", worktreePath, sha]);

      // Detection runs at the base commit, so the baseline matches what was failing there.
      const detected = await detectProject(worktreePath);
      await setupWorktree(repoRoot, worktreePath, config, detected, {
        logDir,
        maxChars: config.circuitBreakers.toolOutputMaxChars,
      });
      const checks: Record<string, BaselineCheck> = {};
      const summaries: BaselineCheckSummary[] = [];

      for (const check of detected.checks) {
        const result = await runTier1Check(
          check,
          worktreePath,
          logDir,
          config.circuitBreakers.toolOutputMaxChars
        );
        const signatures = result.passed
          ? []
          : await collectFailureSignatures(result.fullLogPath, worktreePath);
        checks[check.id] = {
          exitCode: result.exitCode,
          ...(result.failureHash ? { failureHash: result.failureHash } : {}),
          signatures,
        };
        summaries.push({
          id: check.id,
          exitCode: result.exitCode,
          passed: result.passed,
          signatures: signatures.length,
        });
      }

      const baseline: BaselineFile = {
        version: 1,
        baseSha: sha,
        createdAt: new Date().toISOString(),
        checks,
      };
      await writeJsonAtomic(baselinePath, baseline, { redact: true });

      return { baseRef: ref, baseSha: sha, baselinePath, checks: summaries };
    } finally {
      await removeBaselineWorktree(repoRoot, worktreePath);
    }
  },
});
