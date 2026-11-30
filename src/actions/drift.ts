import { z } from "zod";
import { defineAction } from "./define-action.js";
import { loadLoopsyncConfig } from "../adapters/detector.js";
import { resolveDefaultBranch } from "../git/default-branch.js";
import { checkDrift, currentHeadSha, refExists, type DriftReport } from "../git/drift.js";

export const driftInputSchema = z
  .object({
    target: z.string().min(1).optional(),
    baseBranch: z.string().min(1).optional(),
  })
  .strict();

export interface DriftActionResult extends DriftReport {
  targetRef: string;
  headSha: string;
}

export const driftAction = defineAction({
  name: "drift",
  description:
    "Side-effect-free merge-tree drift check between the current HEAD and a target ref.",
  inputSchema: driftInputSchema,
  async handler(input, ctx): Promise<DriftActionResult> {
    const config = await loadLoopsyncConfig(ctx.repoRoot);
    const branch =
      input.baseBranch ?? (await resolveDefaultBranch(ctx.repoRoot, config?.project.defaultBranch));
    const targetRef = input.target ?? (branch.startsWith("origin/") ? branch : `origin/${branch}`);

    if (!(await refExists(ctx.repoRoot, targetRef))) {
      throw new Error(
        `Cannot resolve drift target ${targetRef}. Fetch the base branch or pass --target <ref>.`
      );
    }

    const headSha = await currentHeadSha(ctx.repoRoot);
    const report = await checkDrift(ctx.repoRoot, targetRef);
    return { ...report, targetRef, headSha };
  },
});
