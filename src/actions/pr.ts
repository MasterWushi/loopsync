import { z } from "zod";
import { actionTelemetryContext, defineAction } from "./define-action.js";
import { emitEvent } from "../telemetry/index.js";
import { currentHeadSha } from "../git/drift.js";
import { publishDraftPr, type PublishDraftPrResult } from "../git/github.js";
import {
  findPassingReceipt,
  readRunState,
  renderReceiptMarkdown,
  writeRunState,
  type RunState,
} from "../state/store.js";

export const prInputSchema = z
  .object({
    runId: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    base: z.string().min(1).optional(),
    body: z.string().optional(),
    issue: z.coerce.number().int().positive().optional(),
  })
  .strict();

export class PrGateError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "PrGateError";
  }
}

export interface PrResult extends PublishDraftPrResult {
  runId: string;
  sha: string;
}

export const prAction = defineAction({
  name: "pr",
  description:
    "Require a passing verification receipt for current HEAD, then push and open or update a Draft PR.",
  inputSchema: prInputSchema,
  async handler(input, ctx): Promise<PrResult> {
    const repoRoot = ctx.repoRoot;
    let state: RunState | null = null;
    if (input.runId) {
      try {
        state = await readRunState(repoRoot, input.runId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    // Git operations run where the work lives: the run's worktree, else the invocation dir.
    const gitCwd = state?.worktreePath ?? ctx.cwd ?? repoRoot;
    const sha = await currentHeadSha(gitCwd);
    const receipt = await findPassingReceipt(repoRoot, sha, input.runId);
    if (!receipt) {
      throw new PrGateError(
        `No passing verification receipt for HEAD ${sha}. Run \`loopsync verify\` and fix failures first.`
      );
    }

    const runId = input.runId ?? receipt.runId ?? "adhoc";
    if (!state && runId !== "adhoc") {
      try {
        state = await readRunState(repoRoot, runId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }

    const issueNumber = input.issue ?? state?.issueNumber;
    const attachPaths = (receipt.tier2?.artifacts ?? [])
      .filter((artifact) => artifact.kind === "screenshot")
      .map((artifact) => artifact.path);
    const result = await publishDraftPr(gitCwd, {
      runId,
      stateRoot: repoRoot,
      title: input.title ?? `loopsync: ${issueNumber ? `issue #${issueNumber}` : sha.slice(0, 7)}`,
      ...(input.body ? { body: input.body } : {}),
      ...(issueNumber ? { issueNumber } : {}),
      ...(input.base ? { base: input.base } : {}),
      ...(attachPaths.length > 0 ? { attachPaths } : {}),
      receiptMarkdown: renderReceiptMarkdown(receipt),
    });

    if (state) {
      await writeRunState(repoRoot, runId, {
        ...state,
        status: "pr_open",
        ...(result.number ? { prNumber: result.number } : {}),
        updatedAt: new Date().toISOString(),
      });
    }

    if (runId !== "adhoc") {
      const telemetry = await actionTelemetryContext(repoRoot, runId, { gitSha: sha });
      await emitEvent(telemetry, "pr.open", {
        pr: result.number,
        url: result.url,
        created: result.created,
        branch: result.branch,
        base: result.base,
        sha,
      });
    }

    return { ...result, runId, sha };
  },
});
