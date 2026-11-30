import { z } from "zod";
import { defineAction } from "./define-action.js";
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
    const sha = await currentHeadSha(repoRoot);
    const receipt = await findPassingReceipt(repoRoot, sha, input.runId);
    if (!receipt) {
      throw new PrGateError(
        `No passing verification receipt for HEAD ${sha}. Run \`loopsync verify\` and fix failures first.`
      );
    }

    const runId = input.runId ?? receipt.runId ?? "adhoc";
    let state: RunState | null = null;
    try {
      state = await readRunState(repoRoot, runId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    const issueNumber = input.issue ?? state?.issueNumber;
    const result = await publishDraftPr(repoRoot, {
      runId,
      title: input.title ?? `loopsync: ${issueNumber ? `issue #${issueNumber}` : sha.slice(0, 7)}`,
      ...(input.body ? { body: input.body } : {}),
      ...(issueNumber ? { issueNumber } : {}),
      ...(input.base ? { base: input.base } : {}),
      receiptMarkdown: renderReceiptMarkdown(receipt),
    });

    if (state) {
      await writeRunState(repoRoot, runId, {
        ...state,
        status: "pr_open",
        updatedAt: new Date().toISOString(),
      });
    }

    return { ...result, runId, sha };
  },
});
