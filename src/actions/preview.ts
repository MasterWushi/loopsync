import { z } from "zod";
import { defineAction } from "./define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { assertInsideWorktree } from "../git/worktree.js";
import { readRunState, runDirectory, type RunState } from "../state/store.js";
import { runTier2, type Tier2RunResult } from "../verify/tier2.js";

const routesOverrideSchema = z
  .union([z.array(z.string().min(1)).nonempty(), z.string().min(1)])
  .transform((value) =>
    Array.isArray(value) ? value : value.split(",").map((route) => route.trim()).filter(Boolean)
  )
  .refine((routes) => routes.length > 0, "routes must contain at least one path");

export const previewInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    /** Overrides `verification.tier2.routes` for this run. */
    routes: routesOverrideSchema.optional(),
    /** Copy captured ARIA snapshots into `verification.tier2.baselineDir`. */
    updateBaseline: z.boolean().optional(),
  })
  .strict();

export interface PreviewResult extends Tier2RunResult {
  runId: string;
  worktreePath: string;
  passed: boolean;
}

export const previewAction = defineAction({
  name: "preview",
  description:
    "Run Tier 2 runtime/visual verification: start the preview server, capture routes with playwright-cli, and record anomalies. Use updateBaseline to write ARIA baselines.",
  inputSchema: previewInputSchema,
  async handler(input, ctx): Promise<PreviewResult> {
    const requestedRunId = input.runId ?? ctx.runId;
    const runId = requestedRunId ?? "adhoc";
    let worktreePath = ctx.cwd ?? ctx.repoRoot;

    if (requestedRunId) {
      let state: RunState;
      try {
        state = await readRunState(ctx.repoRoot, requestedRunId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(
            `Run ${requestedRunId} not found under ${runDirectory(ctx.repoRoot, requestedRunId)} (state.json missing).`
          );
        }
        throw error;
      }
      if (!state.worktreePath) {
        throw new Error(`Run ${requestedRunId} has no worktreePath in state.json`);
      }
      worktreePath = state.worktreePath;
      await assertInsideWorktree(worktreePath, state.worktreePath);
    }

    const config =
      (await loadLoopsyncConfig(worktreePath)) ??
      (worktreePath !== ctx.repoRoot ? await loadLoopsyncConfig(ctx.repoRoot) : null) ??
      DEFAULT_LOOPSYNC_CONFIG;
    const tier2 = config.verification.tier2;
    if (!tier2.previewCmd || !tier2.readyUrl) {
      throw new Error(
        "Tier 2 is not configured: set verification.tier2.previewCmd and " +
          "verification.tier2.readyUrl in loopsync.json (or loopsync.yaml), then run `loopsync preview`."
      );
    }

    const result = await runTier2({
      repoRoot: ctx.repoRoot,
      runId,
      worktreePath,
      config: { ...tier2, routes: input.routes ?? tier2.routes },
      updateBaseline: input.updateBaseline === true,
    });

    return {
      ...result,
      runId,
      worktreePath,
      passed: result.status !== "failed",
    };
  },
});
