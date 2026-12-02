// Review step: after a passing wave gate, an independent reviewer agent inspects the
// gated diff against the SPEC acceptance criteria in a fresh, read-only worktree. The
// reviewer never sees the builder's prompt, transcript, or session.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { RoleConfig } from "../../config/roles.js";
import { currentHeadSha, gitOutput } from "../../git/drift.js";
import { ensureLoopsyncGitignored, removeWorktree } from "../../git/worktree.js";
import { getHarness } from "../../harnesses/index.js";
import type { HarnessLaunchOptions, HarnessResult } from "../../harnesses/types.js";
import {
  logsDir,
  runDirectory,
  type EngineReview,
  type EngineReviewCriterion,
  type Task,
} from "../../state/store.js";
import { parseAcceptanceCriteria, type AcceptanceCriterion } from "../../verify/criteria.js";
import { launchWithFallback, type LaunchCandidate } from "../fallback.js";
import { errorMessage, readOptional } from "../util.js";
import { builderLaunchCandidates } from "./prepare.js";

/** Largest diff (in characters) embedded in the reviewer prompt; longer diffs are cut loudly. */
export const MAX_REVIEW_DIFF_CHARS = 200 * 1024;

/** Reviewer output contract: the last JSON object in the harness output must match this. */
const reviewOutputSchema = z.object({
  verdict: z.enum(["approve", "block"]),
  summary: z.string().default(""),
  criteria: z
    .array(
      z.object({
        id: z.string(),
        verdict: z.enum(["pass", "fail"]),
        reason: z.string().default(""),
      })
    )
    .default([]),
});

type ReviewOutput = z.infer<typeof reviewOutputSchema>;

export interface ReviewStepInput {
  repoRoot: string;
  runId: string;
  wave: number;
  mode: "shadow" | "gated";
  /** Resolved `reviewer` role config. */
  role: RoleConfig;
  /** The run's base commit; the diff starts here. */
  baseSha: string;
  /** The gated candidate commit under review. */
  sha: string;
  tasks: Task[];
  timeoutMs: number;
  /** Full harness log spillover path; defaults under the run's logs directory. */
  logPath?: string;
}

export interface ReviewStepDeps {
  /** Replacement harness launcher; tests inject a fake. */
  launch?: (candidate: LaunchCandidate, options: HarnessLaunchOptions) => Promise<HarnessResult>;
}

function reviewLogPath(input: ReviewStepInput): string {
  return input.logPath ?? join(logsDir(input.repoRoot, input.runId), `review-w${input.wave}.log`);
}

function reviewWorktreePath(repoRoot: string, runId: string, wave: number): string {
  return join(repoRoot, ".loopsync", "worktrees", `${runId}--review-w${wave}`);
}

/** The worker's report text: stdout when it has content, else the loud log excerpt. */
function outputText(result: HarnessResult): string {
  return result.stdout && result.stdout.trim() !== "" ? result.stdout : result.excerpt;
}

/**
 * Every balanced top-level JSON object in `text`, in order. Braces inside JSON strings are
 * ignored, and unbalanced input simply yields no candidate rather than an error. Mirrors
 * the envelope parser in `envelopes.ts`; kept here so the review step owns its contract.
 */
function balancedJsonObjects(text: string): string[] {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, index + 1));
        start = -1;
      }
    }
  }
  return objects;
}

/**
 * The last JSON object matching the reviewer contract, or undefined. Claude's stdout is a
 * stream-json transcript, so a `result` event's string payload is scanned as well.
 */
function parseReviewOutput(text: string): ReviewOutput | undefined {
  const candidates = balancedJsonObjects(text);
  for (const candidate of [...candidates]) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        typeof (parsed as { result?: unknown }).result === "string"
      ) {
        candidates.push(...balancedJsonObjects((parsed as { result: string }).result));
      }
    } catch {
      // Not JSON; the schema pass below skips it too.
    }
  }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    try {
      const result = reviewOutputSchema.safeParse(JSON.parse(candidates[index]!));
      if (result.success) return result.data;
    } catch {
      // Malformed JSON; keep looking for an earlier valid object.
    }
  }
  return undefined;
}

/** Keep the head of an oversized diff and say loudly that it was cut. */
function capDiff(diff: string): string {
  if (diff.length <= MAX_REVIEW_DIFF_CHARS) return diff;
  return `${diff.slice(0, MAX_REVIEW_DIFF_CHARS)}\n\n[diff truncated: showing ${MAX_REVIEW_DIFF_CHARS} of ${diff.length} characters]`;
}

/** Reviewer prompt: acceptance criteria, wave task list, and the gated diff only. */
function buildReviewPrompt(options: {
  criteria: AcceptanceCriterion[];
  tasks: Task[];
  diff: string;
  baseSha: string;
  sha: string;
}): string {
  const criteria = options.criteria.map((criterion) => `- **${criterion.id}** — ${criterion.text}`);
  const tasks = options.tasks.map((task) => `- ${task.id}: ${task.title}`);
  return [
    "# loopsync reviewer rules",
    "- You are an independent reviewer. You run read-only in a fresh worktree.",
    "- Do not edit files, do not commit, and do not change the worktree in any way.",
    "- Evaluate only the acceptance criteria below against the diff.",
    "- Be strict: a criterion passes only when the diff demonstrably satisfies it.",
    "",
    "# Acceptance criteria",
    ...(criteria.length > 0 ? criteria : ["_No acceptance criteria._"]),
    "",
    "# Tasks in this wave",
    ...(tasks.length > 0 ? tasks : ["_No tasks._"]),
    "",
    `# Diff ${options.baseSha}..${options.sha}`,
    "```diff",
    capDiff(options.diff).trimEnd(),
    "```",
    "",
    "# Verdict format",
    'End your answer with one JSON object and nothing after it: {"verdict":"approve"|"block","summary":"...","criteria":[{"id":"AC-1","verdict":"pass"|"fail","reason":"..."}]}',
  ].join("\n");
}

async function prepareReviewWorktree(
  repoRoot: string,
  runId: string,
  wave: number,
  sha: string
): Promise<string> {
  const worktreesRoot = join(repoRoot, ".loopsync", "worktrees");
  const reviewPath = reviewWorktreePath(repoRoot, runId, wave);
  await ensureLoopsyncGitignored(repoRoot);
  await mkdir(worktreesRoot, { recursive: true });
  // A crashed earlier attempt may have left the path registered or merely on disk.
  await removeWorktree(repoRoot, reviewPath, true).catch(() => undefined);
  await rm(reviewPath, { recursive: true, force: true });
  await gitOutput(repoRoot, ["worktree", "prune"]).catch(() => undefined);
  await gitOutput(repoRoot, ["worktree", "add", "--detach", reviewPath, sha]);
  return reviewPath;
}

async function removeReviewWorktree(repoRoot: string, reviewPath: string): Promise<void> {
  await removeWorktree(repoRoot, reviewPath, true).catch(() => undefined);
  await rm(reviewPath, { recursive: true, force: true }).catch(() => undefined);
  await gitOutput(repoRoot, ["worktree", "prune"]).catch(() => undefined);
}

/** Why the review worktree is no longer pristine, or undefined when it is untouched. */
async function worktreeChange(reviewPath: string, sha: string): Promise<string | undefined> {
  const head = await currentHeadSha(reviewPath);
  if (head !== sha) {
    return `review worktree HEAD moved to ${head} (expected ${sha})`;
  }
  const status = (await gitOutput(reviewPath, ["status", "--porcelain"])).trim();
  if (status !== "") {
    return `review worktree was modified:\n${status}`;
  }
  return undefined;
}

/** One verdict per SPEC criterion; a criterion the reviewer failed to report counts as fail. */
function projectCriteria(
  specCriteria: AcceptanceCriterion[],
  output: ReviewOutput
): EngineReviewCriterion[] {
  const reported = new Map(output.criteria.map((criterion) => [criterion.id, criterion]));
  return specCriteria.map((criterion) => {
    const match = reported.get(criterion.id);
    return match
      ? { id: criterion.id, verdict: match.verdict, reason: match.reason }
      : {
          id: criterion.id,
          verdict: "fail" as const,
          reason: "Reviewer did not report this criterion.",
        };
  });
}

/**
 * Run the engine review for one gated wave. Returns an {@link EngineReview}; it never throws:
 * launch failures, unparseable output, and a modified review worktree all come back as
 * verdict `error`, and the review worktree is removed on every path.
 */
export async function runReviewStep(
  input: ReviewStepInput,
  deps: ReviewStepDeps = {}
): Promise<EngineReview> {
  const reviewedAt = () => new Date().toISOString();
  const skip = (summary: string): EngineReview => ({
    mode: input.mode,
    verdict: "skipped",
    sha: input.sha,
    criteria: [],
    summary,
    reviewedAt: reviewedAt(),
  });

  const spec = await readOptional(join(runDirectory(input.repoRoot, input.runId), "SPEC.md"));
  if (spec.trim() === "") {
    return skip("No SPEC.md in the run directory; review skipped.");
  }
  const criteria = parseAcceptanceCriteria(spec);
  if (criteria.length === 0) {
    return skip("SPEC.md has no acceptance criteria; review skipped.");
  }

  let sha: string;
  try {
    sha = (await gitOutput(input.repoRoot, ["rev-parse", `${input.sha}^{commit}`])).trim();
  } catch (error) {
    return {
      mode: input.mode,
      verdict: "error",
      sha: input.sha,
      criteria: [],
      summary: `Review could not resolve ${input.sha}: ${errorMessage(error)}`,
      reviewedAt: reviewedAt(),
    };
  }

  const launch =
    deps.launch ?? ((candidate: LaunchCandidate, options: HarnessLaunchOptions) =>
      getHarness(candidate.harness).launch(options));
  const reviewPath = reviewWorktreePath(input.repoRoot, input.runId, input.wave);
  let winner: LaunchCandidate | undefined;
  let worktreeReady = false;

  try {
    worktreeReady = true;
    await prepareReviewWorktree(input.repoRoot, input.runId, input.wave, sha);

    const diff = await gitOutput(input.repoRoot, ["diff", `${input.baseSha}..${sha}`]);
    const prompt = buildReviewPrompt({
      criteria,
      tasks: input.tasks,
      diff,
      baseSha: input.baseSha,
      sha,
    });

    const { candidates } = builderLaunchCandidates(input.role);
    const timeoutSec = Math.max(1, Math.ceil(input.timeoutMs / 1000));
    const logPath = reviewLogPath(input);
    const launched = await launchWithFallback(candidates, (candidate) =>
      launch(candidate, {
        cwd: reviewPath,
        prompt,
        mode: "plan",
        timeoutSec,
        mcpConfigDir: join(runDirectory(input.repoRoot, input.runId), "telemetry"),
        logPath,
        model: candidate.model,
        ...(candidate.provider === undefined ? {} : { provider: candidate.provider }),
        ...(candidate.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: candidate.reasoningEffort }),
      })
    );
    winner = launched.candidate;

    const changed = await worktreeChange(reviewPath, sha);
    if (changed !== undefined) {
      return {
        mode: input.mode,
        verdict: "error",
        sha,
        harness: winner.harness,
        model: winner.model,
        criteria: [],
        summary: `Review worktree integrity check failed: ${changed}`,
        reviewedAt: reviewedAt(),
      };
    }

    const text = outputText(launched.result);
    const output = parseReviewOutput(text);
    if (output === undefined) {
      return {
        mode: input.mode,
        verdict: "error",
        sha,
        harness: winner.harness,
        model: winner.model,
        criteria: [],
        summary: "Review output had no valid JSON verdict.",
        reviewedAt: reviewedAt(),
      };
    }

    const reviewCriteria = projectCriteria(criteria, output);
    const failing = reviewCriteria.filter((criterion) => criterion.verdict === "fail");
    let verdict: EngineReview["verdict"] = output.verdict;
    let summary = output.summary.trim();
    if (verdict === "approve" && failing.length > 0) {
      verdict = "block";
      const ids = failing.map((criterion) => criterion.id).join(", ");
      summary = summary === "" ? `Blocked by failing criteria: ${ids}.` : `${summary} (blocked by failing criteria: ${ids})`;
    }
    return {
      mode: input.mode,
      verdict,
      sha,
      harness: winner.harness,
      model: winner.model,
      criteria: reviewCriteria,
      summary,
      reviewedAt: reviewedAt(),
    };
  } catch (error) {
    return {
      mode: input.mode,
      verdict: "error",
      sha,
      ...(winner === undefined ? {} : { harness: winner.harness, model: winner.model }),
      criteria: [],
      summary: `Review failed: ${errorMessage(error)}`,
      reviewedAt: reviewedAt(),
    };
  } finally {
    if (worktreeReady) {
      await removeReviewWorktree(input.repoRoot, reviewPath);
    }
  }
}
