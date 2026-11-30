import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { checkAuthAndRepo } from "../git/github.js";
import { fetchReviewThreads, type ReviewThread } from "../git/github-feedback.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { readRunState, runDirectory, writeJsonAtomic, type RunState } from "../state/store.js";
import { truncateLoudly } from "../verify/tier1.js";
import { defineAction } from "./define-action.js";

export const reviewsInputSchema = z
  .object({
    runId: z.string().min(1),
    pr: z.coerce.number().int().positive().optional(),
  })
  .strict();

export interface ReviewCommentSummary {
  author: string;
  body: string;
  url: string;
  createdAt: string;
  truncated: boolean;
}

export interface ReviewThreadSummary {
  id: string;
  path: string;
  line: number | null;
  comments: ReviewCommentSummary[];
}

export interface ReviewsResult {
  runId: string;
  pr: number;
  repository: string;
  fetchedThreads: number;
  unresolvedThreads: number;
  threads: ReviewThreadSummary[];
  reviewsPath: string;
}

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

function summarizeThread(
  thread: ReviewThread,
  reviewsPath: string,
  maxBodyChars: number
): ReviewThreadSummary {
  return {
    id: thread.id,
    path: thread.path,
    line: thread.line,
    comments: thread.comments.map((comment) => {
      const body = redactSecrets(comment.body);
      const { truncated, excerpt } = truncateLoudly(body, reviewsPath, maxBodyChars);
      return {
        author: comment.author,
        body: excerpt,
        url: comment.url,
        createdAt: comment.createdAt,
        truncated,
      };
    }),
  };
}

export const reviewsAction = defineAction({
  name: "reviews",
  description:
    "Fetch unresolved, non-outdated PR review threads with redacted, truncated bodies and save the full JSON.",
  inputSchema: reviewsInputSchema,
  async handler(input, ctx): Promise<ReviewsResult> {
    const repoRoot = ctx.repoRoot;
    const state = await loadRun(repoRoot, input.runId);
    const pr = input.pr ?? state.prNumber;
    if (!pr) {
      throw new Error(
        `Run ${input.runId} has no prNumber in state.json; pass --pr <N> or run \`loopsync pr\` first.`
      );
    }

    const ghCwd = state.worktreePath || ctx.cwd || repoRoot;
    const repository = await checkAuthAndRepo(ghCwd);
    const allThreads = await fetchReviewThreads(ghCwd, {
      owner: repository.owner,
      name: repository.name,
      pr,
    });
    const openThreads = allThreads.filter(
      (thread) => !thread.isResolved && !thread.isOutdated
    );

    const reviewsPath = join(runDirectory(repoRoot, input.runId), "reviews.json");
    const config = (await loadLoopsyncConfig(ghCwd)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const maxBodyChars = config.circuitBreakers.toolOutputMaxChars;

    const threads = openThreads.map((thread) =>
      summarizeThread(thread, reviewsPath, maxBodyChars)
    );
    const fullThreads = openThreads.map((thread) => ({
      ...thread,
      comments: thread.comments.map((comment) => ({
        ...comment,
        body: redactSecrets(comment.body),
      })),
    }));

    await writeJsonAtomic(
      reviewsPath,
      {
        version: 1,
        runId: input.runId,
        pr,
        repository: `${repository.owner}/${repository.name}`,
        fetchedAt: new Date().toISOString(),
        fetchedThreads: allThreads.length,
        unresolvedThreads: openThreads.length,
        resolvedThreads: allThreads.filter((thread) => thread.isResolved).length,
        outdatedThreads: allThreads.filter((thread) => thread.isOutdated).length,
        threads: fullThreads,
      },
      { redact: true }
    );

    return {
      runId: input.runId,
      pr,
      repository: `${repository.owner}/${repository.name}`,
      fetchedThreads: allThreads.length,
      unresolvedThreads: openThreads.length,
      threads,
      reviewsPath,
    };
  },
});
