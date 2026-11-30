import { access, cp, mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { actionTelemetryContext, defineAction } from "./define-action.js";
import { resolveBaseBranch } from "../git/base-branch.js";
import { gitOutput, isAncestorRef, refExists } from "../git/drift.js";
import { deleteRunRefs, removeWorktree, runRefPrefix } from "../git/worktree.js";
import { readRunState, runDirectory, type RunState } from "../state/store.js";
import { emitEvent, telemetrySnapshotDirectory } from "../telemetry/index.js";

/** Run-state entries copied to `.loopsync/telemetry/<runId>/snapshot/`. */
export const TELEMETRY_SNAPSHOT_ENTRIES = [
  "SPEC.md",
  "tasks.json",
  "state.json",
  "receipts",
  "logs",
] as const;

/**
 * Copy the run's SPEC, tasks, state, receipts, and logs to the telemetry snapshot directory.
 * Missing entries are skipped. Never throws. Returns the entries that were copied.
 */
export async function snapshotRunForTelemetry(
  repoRoot: string,
  runId: string,
  enabled = true
): Promise<string[]> {
  if (!enabled) return [];
  const copied: string[] = [];
  try {
    const source = runDirectory(repoRoot, runId);
    const target = telemetrySnapshotDirectory(repoRoot, runId);
    await mkdir(target, { recursive: true });
    for (const entry of TELEMETRY_SNAPSHOT_ENTRIES) {
      const from = join(source, entry);
      if (!(await pathExists(from))) continue;
      try {
        await cp(from, join(target, entry), { recursive: true, force: true });
        copied.push(entry);
      } catch {
        // Skip an entry that cannot be copied; keep the rest.
      }
    }
  } catch {
    // Telemetry never blocks clean or land.
  }
  return copied;
}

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

  let baseBranch = state?.baseBranch;
  if (baseBranch) {
    try {
      // Old runs started from a SHA store the SHA as baseBranch; resolve it to a branch.
      baseBranch = (await resolveBaseBranch(repoRoot, baseBranch)).branch;
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
      baseBranch = undefined;
    }
  }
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

  try {
    const refs = await deleteRunRefs(repoRoot, runId);
    if (refs.length > 0) {
      removed.push(`saved worker refs ${runRefPrefix(runId)}* (${refs.length})`);
    }
  } catch (error) {
    warnings.push(
      `Could not delete saved worker refs ${runRefPrefix(runId)}*: ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
  }

  const telemetry = await actionTelemetryContext(repoRoot, runId);
  if (!options.keepRunDirectory && (await pathExists(runDir))) {
    // Failed runs are the most useful data: copy the run state before it is deleted.
    await snapshotRunForTelemetry(repoRoot, runId, telemetry.enabled !== false);
    await rm(runDir, { recursive: true, force: true });
    removed.push(runDir);
  }
  // `.loopsync/telemetry/<runId>/` is outside the run directory and is never removed.

  await emitEvent(telemetry, "clean", {
    force: options.force ?? false,
    keptRunDirectory: options.keepRunDirectory ?? false,
    removed: removed.length,
    kept: kept.length,
    warnings: warnings.length,
  });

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
