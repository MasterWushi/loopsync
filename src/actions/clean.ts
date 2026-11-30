import { access, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { gitOutput, isAncestorRef, refExists } from "../git/drift.js";
import { removeWorktree } from "../git/worktree.js";
import { readRunState, runDirectory, type RunState } from "../state/store.js";

export const cleanInputSchema = z
  .object({
    runId: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict();

export class CleanError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "CleanError";
  }
}

export interface CleanResult {
  runId: string;
  /** Paths and refs that were removed, in removal order. */
  removed: string[];
  /** Items that were intentionally left in place, with the reason. */
  kept: string[];
  warnings: string[];
}

export interface CleanOptions {
  force?: boolean;
  /** Keep `.loopsync/runs/<runId>/` so the audit trail survives (`land` uses this). */
  keepRunDirectory?: boolean;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Only `.loopsync/worktrees/<runId>` may be touched; never the main checkout. */
function assertInsideLoopsync(repoRoot: string, candidate: string): string {
  const allowedRoot = resolve(repoRoot, ".loopsync", "worktrees");
  const resolved = resolve(candidate);
  const inside = relative(allowedRoot, resolved);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
    throw new CleanError(
      `Refusing to remove worktree ${resolved}: it is outside ${allowedRoot} (or is the main checkout).`
    );
  }
  return resolved;
}

function inferredBranch(runId: string, state: RunState | null): string {
  if (state?.branch) {
    return state.branch;
  }
  if (state?.issueNumber !== undefined) {
    return `loopsync/issue-${state.issueNumber}`;
  }
  return `loopsync/${runId}`;
}

async function worktreeBranch(worktreePath: string): Promise<string | null> {
  try {
    const branch = (await gitOutput(worktreePath, ["branch", "--show-current"])).trim();
    return branch || null;
  } catch {
    return null;
  }
}

/**
 * Remove a run's worktree, run directory, and merged run branch. Nothing outside
 * `.loopsync/` and the `loopsync/*` run branch is ever touched.
 */
export async function cleanRun(
  repoRoot: string,
  runId: string,
  options: CleanOptions = {}
): Promise<CleanResult> {
  const runDir = runDirectory(repoRoot, runId);
  const removed: string[] = [];
  const kept: string[] = [];
  const warnings: string[] = [];

  let state: RunState | null = null;
  try {
    state = await readRunState(repoRoot, runId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    warnings.push(`Run state for ${runId} is missing; cleaning what can be found.`);
  }

  const worktreePath = assertInsideLoopsync(
    repoRoot,
    state?.worktreePath || join(repoRoot, ".loopsync", "worktrees", runId)
  );
  const branch = (await worktreeBranch(worktreePath)) ?? inferredBranch(runId, state);

  if (await pathExists(worktreePath)) {
    let dirty = "";
    try {
      dirty = (await gitOutput(worktreePath, ["status", "--porcelain"])).trim();
    } catch (error) {
      if (!options.force) {
        throw new CleanError(
          `Could not inspect worktree ${worktreePath}: ` +
            `${error instanceof Error ? error.message : String(error)}. Pass force to remove it anyway.`
        );
      }
    }
    if (dirty && !options.force) {
      throw new CleanError(
        `Worktree ${worktreePath} has uncommitted changes. Commit them, or pass force to discard them.`
      );
    }
    try {
      await removeWorktree(repoRoot, worktreePath, options.force ?? false);
    } catch (error) {
      throw new CleanError(
        `Could not remove worktree ${worktreePath}: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }
    removed.push(worktreePath);
  } else {
    warnings.push(`Worktree ${worktreePath} is already removed.`);
  }

  const baseBranch = state?.baseBranch;
  const branchRef = `refs/heads/${branch}`;
  if (branch === baseBranch || !branch.startsWith("loopsync/")) {
    kept.push(`Branch ${branch} is not a run branch; kept it.`);
  } else if (!(await refExists(repoRoot, branchRef))) {
    warnings.push(`Branch ${branch} is already deleted.`);
  } else if (options.force) {
    await gitOutput(repoRoot, ["branch", "-D", branch]);
    removed.push(`branch ${branch}`);
  } else if (
    baseBranch &&
    (await isAncestorRef(repoRoot, branchRef, `refs/heads/${baseBranch}`))
  ) {
    try {
      // The merge is checked against the base branch above, not HEAD, so use -D here.
      await gitOutput(repoRoot, ["branch", "-D", branch]);
      removed.push(`branch ${branch}`);
    } catch (error) {
      kept.push(
        `Branch ${branch} is merged but could not be deleted: ` +
          `${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else if (!baseBranch) {
    kept.push(`Branch ${branch} kept: run state has no base branch to confirm the merge.`);
  } else {
    kept.push(`Branch ${branch} is not merged into ${baseBranch}; kept it (pass force to delete).`);
  }

  if (!options.keepRunDirectory && (await pathExists(runDir))) {
    await rm(runDir, { recursive: true, force: true });
    removed.push(runDir);
  }

  return { runId, removed, kept, warnings };
}

export const cleanAction = defineAction({
  name: "clean",
  description:
    "Remove a run's worktree, run directory, and merged run branch. Refuses a dirty worktree " +
    "unless force is set, and deletes an unmerged branch only with force.",
  inputSchema: cleanInputSchema,
  async handler(input, ctx): Promise<CleanResult> {
    return cleanRun(ctx.repoRoot, input.runId, { force: input.force });
  },
});
