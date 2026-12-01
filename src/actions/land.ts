import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { cleanRun, snapshotRunForTelemetry } from "./clean.js";
import { actionTelemetryContext, defineAction } from "./define-action.js";
import { emitEvent, emitOutcome } from "../telemetry/index.js";
import { runVerify } from "./verify.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { resolveBaseBranch } from "../git/base-branch.js";
import { deleteRunRefs, runRefPrefix } from "../git/worktree.js";
import { currentHeadSha, gitOutput, isAncestorRef, refExists } from "../git/drift.js";
import { labelJudgeEvals } from "../verify/judge.js";
import {
  findPassingReceipt,
  isInPlaceRun,
  readRunState,
  readTasks,
  receiptHasQuickChecks,
  writeRunState,
  type RunState,
  type TasksJson,
} from "../state/store.js";

export const landReviewInputSchema = z
  .object({
    passed: z.boolean(),
    reviewer: z.string().min(1),
    summary: z.string().min(1),
  })
  .strict();

export const landInputSchema = z
  .object({
    runId: z.string().min(1),
    review: landReviewInputSchema,
    keep: z.boolean().optional(),
    allowIncompleteTasks: z
      .boolean()
      .describe("Land even when tasks.json has failed, blocked, pending, or in_progress tasks.")
      .optional(),
  })
  .strict();

const INCOMPLETE_TASK_STATUSES = new Set(["failed", "blocked", "pending", "in_progress"]);

interface IncompleteTask {
  id: string;
  status: string;
}

/** Tasks that block land. A missing tasks.json blocks nothing. */
async function incompleteTasks(repoRoot: string, runId: string): Promise<IncompleteTask[]> {
  let tasks: TasksJson;
  try {
    tasks = await readTasks(repoRoot, runId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return [];
    }
    throw new LandGateError(`Could not read tasks.json for run ${runId}: ${errorMessage(error)}`);
  }
  return tasks.tasks
    .filter((task) => INCOMPLETE_TASK_STATUSES.has(task.status))
    .map((task) => ({ id: task.id, status: task.status }));
}

export class LandGateError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "LandGateError";
  }
}

export interface LandVerifySummary {
  passed: boolean;
  sha: string;
  receiptPath: string;
}

export interface LandResult {
  runId: string;
  target: string;
  landedSha: string;
  rebased: boolean;
  /** Set to "in-place" when the run landed on the user's linked-worktree branch. */
  layout?: "in-place";
  verify?: LandVerifySummary;
  cleaned: string[];
  warnings?: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function revParse(cwd: string, ref: string): Promise<string> {
  return (await gitOutput(cwd, ["rev-parse", ref])).trim();
}

/** Paths whose worktree has `branch` checked out, from `git worktree list --porcelain`. */
async function branchCheckouts(repoRoot: string, branch: string): Promise<string[]> {
  const output = await gitOutput(repoRoot, ["worktree", "list", "--porcelain"]);
  const wanted = `refs/heads/${branch}`;
  const paths: string[] = [];
  let currentPath: string | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (line.startsWith("branch ") && currentPath) {
      if (line.slice("branch ".length).trim() === wanted) {
        paths.push(currentPath);
      }
    } else if (line.trim() === "") {
      currentPath = null;
    }
  }
  return paths;
}

interface TargetCheckout {
  mainCheckout: boolean;
  other: string[];
}

async function targetCheckoutState(repoRoot: string, target: string): Promise<TargetCheckout> {
  const checkouts = await branchCheckouts(repoRoot, target);
  const repoRootReal = await realpath(resolve(repoRoot));
  const state: TargetCheckout = { mainCheckout: false, other: [] };
  for (const checkoutPath of checkouts) {
    const real = await realpath(resolve(checkoutPath)).catch(() => resolve(checkoutPath));
    if (real === repoRootReal) {
      state.mainCheckout = true;
    } else {
      state.other.push(checkoutPath);
    }
  }
  return state;
}

function assertTargetNotElsewhere(target: string, checkout: TargetCheckout): void {
  if (checkout.other.length > 0) {
    throw new LandGateError(
      `Base branch ${target} is checked out in another worktree (${checkout.other.join(", ")}); ` +
        "close it before landing. Nothing was landed."
    );
  }
}

async function assertRunWorktree(repoRoot: string, runId: string, state: RunState): Promise<string> {
  if (!state.worktreePath) {
    throw new LandGateError(`Run ${runId} has no worktreePath in state.json`);
  }
  const expected = join(repoRoot, ".loopsync", "worktrees", runId);
  let actualReal: string;
  let expectedReal: string;
  try {
    [actualReal, expectedReal] = await Promise.all([
      realpath(resolve(state.worktreePath)),
      realpath(resolve(expected)),
    ]);
  } catch {
    throw new LandGateError(
      `Run ${runId} worktree not found at ${expected}; run \`loopsync start\` again or clean the run.`
    );
  }
  if (actualReal !== expectedReal) {
    throw new LandGateError(
      `Run ${runId} worktree resolves to ${actualReal}, expected ${expectedReal}. Refusing to land from an unmanaged checkout.`
    );
  }
  return actualReal;
}

export const landAction = defineAction({
  name: "land",
  description:
    "Merge a verified, reviewed run into the local base branch with a fast-forward. " +
    "Rebases onto the base when it moved, re-verifies, never pushes, and cleans up unless keep is set. " +
    "In-place runs (a user's linked worktree) only check the HEAD receipt and record the run as landed.",
  inputSchema: landInputSchema,
  async handler(input, ctx): Promise<LandResult> {
    if (input.review.passed !== true) {
      throw new LandGateError("land needs a passing independent review");
    }

    const repoRoot = ctx.repoRoot;
    const runId = input.runId;
    const state = await readRunState(repoRoot, runId);
    const incomplete = await incompleteTasks(repoRoot, runId);
    const allowIncompleteTasks = input.allowIncompleteTasks === true;
    if (incomplete.length > 0 && !allowIncompleteTasks) {
      throw new LandGateError(
        `Run ${runId} has incomplete tasks: ` +
          incomplete.map((task) => `${task.id} (${task.status})`).join(", ") +
          ". Finish or skip them, or pass allowIncompleteTasks: true " +
          "(CLI --allow-incomplete-tasks) to land anyway. Nothing was landed."
      );
    }
    if (isInPlaceRun(state)) {
      return finishLand(repoRoot, runId, input, incomplete, await landInPlace(repoRoot, runId, state));
    }
    const worktreePath = await assertRunWorktree(repoRoot, runId, state);
    const rawBase = state.baseBranch.replace(/^origin\//, "");
    if (!rawBase || rawBase === "HEAD") {
      throw new LandGateError(`Run ${runId} has no usable base branch in state.json`);
    }
    let target: string;
    try {
      // Old runs started from a SHA store the SHA as baseBranch; land needs a branch.
      target = (await resolveBaseBranch(repoRoot, rawBase)).branch;
    } catch (error) {
      throw new LandGateError(`Run ${runId}: ${errorMessage(error)}`);
    }
    if (!(await refExists(repoRoot, `refs/heads/${target}`))) {
      throw new LandGateError(
        `Base branch ${target} does not exist locally; land merges into a local branch only.`
      );
    }
    assertTargetNotElsewhere(target, await targetCheckoutState(repoRoot, target));

    const runBranch = (await gitOutput(worktreePath, ["branch", "--show-current"])).trim();
    if (!runBranch) {
      throw new LandGateError(`Run ${runId} worktree has a detached HEAD`);
    }
    if (runBranch === target) {
      throw new LandGateError(`Run ${runId} worktree is on the base branch ${target}; nothing to land.`);
    }

    const dirty = (await gitOutput(worktreePath, ["status", "--porcelain"])).trim();
    if (dirty) {
      throw new LandGateError(
        `Run ${runId} worktree has uncommitted changes; commit or discard them before landing.`
      );
    }

    const headBefore = await currentHeadSha(worktreePath);
    const receipt = await findPassingReceipt(repoRoot, headBefore, runId);
    if (!receipt) {
      throw new LandGateError(
        `No passing verification receipt for HEAD ${headBefore}. Run \`loopsync verify\` and fix failures first.`
      );
    }

    let targetSha = await revParse(repoRoot, `refs/heads/${target}`);
    let rebased = false;
    let verify: LandVerifySummary | undefined;
    if (!(await isAncestorRef(repoRoot, targetSha, headBefore))) {
      try {
        await gitOutput(worktreePath, ["rebase", target]);
      } catch (error) {
        try {
          await gitOutput(worktreePath, ["rebase", "--abort"]);
        } catch {
          // The abort itself can fail after a broken rebase; the original error matters more.
        }
        throw new LandGateError(
          `Rebase of ${runBranch} onto ${target} hit a conflict: ${errorMessage(error)}. ` +
            "Rebase was aborted and nothing was landed."
        );
      }
      rebased = true;

      // The old baseSha would count changes that landed on the base from other runs
      // against this run's diff guard. Use the new merge base and keep it in state.
      const mergeBase = (await gitOutput(worktreePath, ["merge-base", target, "HEAD"])).trim();
      const rebasedState = await readRunState(repoRoot, runId);
      await writeRunState(repoRoot, runId, {
        ...rebasedState,
        baseSha: mergeBase,
        updatedAt: new Date().toISOString(),
      });

      const verified = await runVerify({ runId, baseSha: mergeBase, mode: "full" }, { repoRoot });
      verify = { passed: verified.passed, sha: verified.sha, receiptPath: verified.receiptPath };
      if (!verified.passed) {
        throw new LandGateError(
          `Verification failed after rebasing ${runBranch} onto ${target} ` +
            `(receipt ${verified.receiptPath}); nothing was landed.`
        );
      }
    } else if (receiptHasQuickChecks(receipt)) {
      // Quick checks never land alone. (After a rebase, the full verify above covers this.)
      const verified = await runVerify(
        { runId, ...(state.baseSha ? { baseSha: state.baseSha } : {}), mode: "full" },
        { repoRoot }
      );
      verify = { passed: verified.passed, sha: verified.sha, receiptPath: verified.receiptPath };
      if (!verified.passed) {
        throw new LandGateError(
          `Full verification failed for ${runBranch} (the HEAD receipt had quick checks only; ` +
            `receipt ${verified.receiptPath}); nothing was landed.`
        );
      }
    }

    const newSha = await currentHeadSha(worktreePath);
    targetSha = await revParse(repoRoot, `refs/heads/${target}`);
    if (!(await isAncestorRef(repoRoot, targetSha, newSha))) {
      throw new LandGateError(
        `Base ${target} moved during landing; run land again. Nothing was landed.`
      );
    }

    // Re-read the checkout state: a worktree could have picked up the base during the rebase.
    const checkout = await targetCheckoutState(repoRoot, target);
    assertTargetNotElsewhere(target, checkout);

    if (checkout.mainCheckout) {
      try {
        await gitOutput(repoRoot, ["merge", "--ff-only", runBranch]);
      } catch (error) {
        throw new LandGateError(
          `Fast-forward of ${target} failed in the main checkout: ${errorMessage(error)}. ` +
            "Nothing was landed; commit or stash the overlapping local changes."
        );
      }
    } else {
      try {
        await gitOutput(repoRoot, [
          "update-ref",
          `refs/heads/${target}`,
          newSha,
          targetSha,
        ]);
      } catch (error) {
        throw new LandGateError(
          `Could not update ${target} to ${newSha}: ${errorMessage(error)}. Nothing was landed.`
        );
      }
    }

    const landedSha = await revParse(repoRoot, `refs/heads/${target}`);
    if (landedSha !== newSha) {
      throw new LandGateError(
        `Base ${target} is at ${landedSha}, expected ${newSha} after landing.`
      );
    }

    return finishLand(repoRoot, runId, input, incomplete, {
      layout: "sibling",
      target,
      landedSha,
      rebased,
      ...(verify ? { verify } : {}),
    });
  },
});

interface LandOutcome {
  layout: "in-place" | "sibling";
  target: string;
  landedSha: string;
  rebased: boolean;
  verify?: LandVerifySummary;
}

/**
 * In-place layout: the candidate is the user's linked worktree on its own branch. Land never
 * moves the base branch and never rebases; it checks that HEAD has a passing receipt and
 * records the run as landed at HEAD.
 */
async function landInPlace(repoRoot: string, runId: string, state: RunState): Promise<LandOutcome> {
  if (!state.worktreePath) {
    throw new LandGateError(`Run ${runId} has no worktreePath in state.json`);
  }
  let checkoutPath: string;
  try {
    checkoutPath = await realpath(resolve(state.worktreePath));
  } catch {
    throw new LandGateError(
      `Run ${runId} checkout ${state.worktreePath} is missing; nothing was landed.`
    );
  }
  const branch = (await gitOutput(checkoutPath, ["branch", "--show-current"])).trim();
  if (!branch) {
    throw new LandGateError(`Run ${runId} checkout ${checkoutPath} has a detached HEAD`);
  }
  if (state.branch && branch !== state.branch) {
    throw new LandGateError(
      `Run ${runId} checkout ${checkoutPath} is on ${branch}, expected ${state.branch}. ` +
        "Nothing was landed."
    );
  }
  const dirty = (await gitOutput(checkoutPath, ["status", "--porcelain"])).trim();
  if (dirty) {
    throw new LandGateError(
      `Run ${runId} checkout ${checkoutPath} has uncommitted changes; commit or discard them before landing.`
    );
  }

  const head = await currentHeadSha(checkoutPath);
  const receipt = await findPassingReceipt(repoRoot, head, runId);
  if (!receipt) {
    throw new LandGateError(
      `No passing verification receipt for HEAD ${head}. Run \`loopsync verify\` and fix failures first.`
    );
  }
  let verify: LandVerifySummary | undefined;
  if (receiptHasQuickChecks(receipt)) {
    // Quick checks never land alone.
    const verified = await runVerify(
      { runId, ...(state.baseSha ? { baseSha: state.baseSha } : {}), mode: "full" },
      { repoRoot }
    );
    verify = { passed: verified.passed, sha: verified.sha, receiptPath: verified.receiptPath };
    if (!verified.passed) {
      throw new LandGateError(
        `Full verification failed for ${branch} (the HEAD receipt had quick checks only; ` +
          `receipt ${verified.receiptPath}); nothing was landed.`
      );
    }
  }
  const landedSha = await currentHeadSha(checkoutPath);
  if (landedSha !== head) {
    throw new LandGateError(`HEAD of ${branch} moved during landing; run land again.`);
  }
  return {
    layout: "in-place",
    target: branch,
    landedSha,
    rebased: false,
    ...(verify ? { verify } : {}),
  };
}

/** Record the run as landed, emit telemetry, and clean up. Never moves any branch. */
async function finishLand(
  repoRoot: string,
  runId: string,
  input: z.infer<typeof landInputSchema>,
  incomplete: IncompleteTask[],
  outcome: LandOutcome
): Promise<LandResult> {
  const { layout, target, landedSha, rebased, verify } = outcome;
  const allowIncompleteTasks = input.allowIncompleteTasks === true;
  const landedAt = new Date().toISOString();
  const latest = await readRunState(repoRoot, runId);
  await writeRunState(repoRoot, runId, {
    ...latest,
    status: "landed",
    landedSha,
    landedAt,
    review: { reviewer: input.review.reviewer, summary: input.review.summary },
    updatedAt: landedAt,
  });

  const cleaned: string[] = [];
  const warnings: string[] = [];

  // Telemetry: never fails land.
  const telemetry = await actionTelemetryContext(repoRoot, runId, { gitSha: landedSha });
  await snapshotRunForTelemetry(repoRoot, runId, telemetry.enabled !== false);
  await emitOutcome(telemetry, "review", {
    passed: input.review.passed,
    reviewer: input.review.reviewer,
    summary: input.review.summary,
  });
  await emitOutcome(telemetry, "land", { landedSha, baseBranch: target });
  await emitEvent(telemetry, "land", {
    landedSha,
    baseBranch: target,
    rebased,
    ...(layout === "in-place" ? { layout } : {}),
    ...(verify ? { verifyPassed: verify.passed } : {}),
    ...(allowIncompleteTasks
      ? { allowIncompleteTasks: true, incompleteTasks: incomplete.map((task) => task.id) }
      : {}),
  });

  // A successful land means a human accepted the run: label the Tier 3 record.
  // Calibration labeling must never fail land.
  try {
    const config = (await loadLoopsyncConfig(repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const labeled = await labelJudgeEvals(repoRoot, config.verification.tier3.evalLogPath, {
      runId,
      commitSha: landedSha,
      field: "humanPrOutcome",
      outcome: "pass",
    });
    if (labeled > 0) {
      await emitOutcome(telemetry, "judge_label", {
        label: "pass",
        source: "human",
        sha: landedSha,
        labeled,
      });
    }
  } catch (error) {
    warnings.push(
      `Landing succeeded, but Tier 3 calibration labeling failed: ${errorMessage(error)}`
    );
  }
  // Saved worker commits are no longer needed once the run is landed.
  try {
    const refs = await deleteRunRefs(repoRoot, runId);
    if (refs.length > 0) {
      cleaned.push(`saved worker refs ${runRefPrefix(runId)}* (${refs.length})`);
    }
  } catch (error) {
    warnings.push(`Landing succeeded, but saved worker refs were not deleted: ${errorMessage(error)}`);
  }
  if (!input.keep) {
    try {
      // In-place: cleanRun never touches the user's checkout or its branch.
      const cleanup = await cleanRun(repoRoot, runId, { keepRunDirectory: true });
      cleaned.push(...cleanup.removed);
      warnings.push(...cleanup.kept, ...cleanup.warnings);
    } catch (error) {
      warnings.push(`Landing succeeded, but cleanup failed: ${errorMessage(error)}`);
    }
  }

  return {
    runId,
    target,
    landedSha,
    rebased,
    ...(layout === "in-place" ? { layout } : {}),
    ...(verify ? { verify } : {}),
    cleaned,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
