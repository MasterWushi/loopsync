import { z } from "zod";
import { actionTelemetryContext, defineAction } from "./define-action.js";
import { emitOutcome } from "../telemetry/index.js";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { labelJudgeEvals, resolveEvalLogPath } from "../verify/judge.js";

export const judgeLabelInputSchema = z
  .object({
    runId: z.string().min(1),
    outcome: z.enum(["pass", "fail"]),
    /** `human` labels `humanPrOutcome`; `ci` labels `ciOutcome`. */
    source: z.enum(["human", "ci"]).default("human"),
    /** Prefer the eval record for this commit; falls back to the newest run record. */
    sha: z.string().min(1).optional(),
  })
  .strict();

export interface JudgeLabelResult {
  runId: string;
  outcome: "pass" | "fail";
  source: "human" | "ci";
  labeled: number;
  evalLogPath: string;
}

export const judgeLabelAction = defineAction({
  name: "judge-label",
  description:
    "Label Tier 3 judge eval records for calibration, for example a rejected run that never landed.",
  inputSchema: judgeLabelInputSchema,
  async handler(input, ctx): Promise<JudgeLabelResult> {
    const config =
      (await loadLoopsyncConfig(ctx.repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const evalLogPath = config.verification.tier3.evalLogPath;
    const target = resolveEvalLogPath(ctx.repoRoot, evalLogPath);
    // Direct handler calls bypass the schema default.
    const source = input.source === "ci" ? "ci" : "human";
    const labeled = await labelJudgeEvals(ctx.repoRoot, evalLogPath, {
      runId: input.runId,
      field: source === "ci" ? "ciOutcome" : "humanPrOutcome",
      outcome: input.outcome,
      ...(input.sha ? { commitSha: input.sha } : {}),
    });
    const telemetry = await actionTelemetryContext(ctx.repoRoot, input.runId);
    await emitOutcome(telemetry, "judge_label", {
      label: input.outcome,
      source,
      ...(input.sha ? { sha: input.sha } : {}),
      labeled,
    });
    return {
      runId: input.runId,
      outcome: input.outcome,
      source,
      labeled,
      evalLogPath: target,
    };
  },
});
