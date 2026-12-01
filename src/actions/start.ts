import { createHash } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { syncRepoFiles } from "./repo-sync.js";
import { DEFAULT_LOOPSYNC_CONFIG, detectProject, loadLoopsyncConfig } from "../adapters/detector.js";
import { resolveBaseBranch } from "../git/base-branch.js";
import { resolveDefaultBranch } from "../git/default-branch.js";
import { gitOutput, isAncestorRef, refExists } from "../git/drift.js";
import {
  assertNotCrossRepoPr,
  checkAuthAndRepo,
  fetchIssue,
  type IssueDetails,
} from "../git/github.js";
import { setupWorktree } from "../git/worktree-setup.js";
import {
  createWorktree,
  detectWorktreeLayout,
  ensureLoopsyncGitignored,
} from "../git/worktree.js";
import { missingBundledSkills, missingBundledSkillsWarning } from "../harnesses/skills.js";
import {
  executionPath,
  runDirectory,
  writeExecutionMd,
  writeFileAtomic,
  writeRunState,
  writeTasks,
  type RunLayout,
  type RunState,
  type TasksJson,
} from "../state/store.js";

export const startInputSchema = z
  .object({
    issue: z.coerce.number().int().positive().optional(),
    prompt: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    criteria: z.array(z.string().min(1)).optional(),
    base: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    layout: z
      .enum(["auto", "in-place", "sibling"])
      .optional()
      .describe(
        '"in-place" works directly in the current linked worktree on its branch; "sibling" ' +
          'creates a new run worktree. "auto" (default) picks in-place only for a clean linked ' +
          "worktree on a named branch that is not the base branch."
      ),
    pr: z.coerce
      .number()
      .int()
      .positive()
      .describe(
        "Optional extra guard: abort when this PR is a fork PR. Still needs issue or prompt."
      )
      .optional(),
  })
  .strict();

export interface StartResult {
  runId: string;
  title: string;
  /** Present only for issue-backed runs. */
  issue?: { number: number; title: string; url: string; labels: string[] };
  branch: string;
  baseBranch: string;
  /** The original base when it was a commit SHA; baseBranch is then a branch containing it. */
  baseRef?: string;
  baseSha: string;
  worktreePath: string;
  /** "in-place": worktreePath is the user's linked worktree; "sibling": a new run worktree. */
  layout: RunLayout;
  specPath: string;
  tasksPath: string;
  executionPath: string;
  statePath: string;
  /** Non-fatal advisories, for example bundled skills missing from the repo. */
  warnings?: string[];
}

const MAX_TITLE_CHARS = 72;
const MAX_SLUG_CHARS = 40;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ResolvedBaseRef {
  /** Ref to create the run branch from, for example `main` or `origin/main`. */
  ref: string;
  warnings: string[];
}

async function commitCount(cwd: string, range: string): Promise<number> {
  const raw = (await gitOutput(cwd, ["rev-list", "--count", range])).trim();
  const count = Number.parseInt(raw, 10);
  return Number.isFinite(count) ? count : 0;
}

/**
 * Prefer the local base branch so unpushed local commits are not silently dropped.
 * Fall back to `origin/<base>` when there is no local branch or when the two diverged.
 */
export async function resolveBaseRef(
  repoRoot: string,
  baseBranch: string
): Promise<ResolvedBaseRef> {
  const localRef = `refs/heads/${baseBranch}`;
  const originRef = `origin/${baseBranch}`;
  const localExists = await refExists(repoRoot, localRef);
  const originExists = await refExists(repoRoot, originRef);

  if (!localExists) {
    return { ref: originExists ? originRef : baseBranch, warnings: [] };
  }
  if (!originExists) {
    return { ref: baseBranch, warnings: [] };
  }

  const ahead = await commitCount(repoRoot, `${originRef}..${localRef}`);
  if (await isAncestorRef(repoRoot, originRef, localRef)) {
    return {
      ref: baseBranch,
      warnings:
        ahead > 0
          ? [
              `Base ${baseBranch} has ${ahead} commits not on ${originRef}; ` +
                "a PR from this run will include them.",
            ]
          : [],
    };
  }

  if (ahead === 0) {
    return {
      ref: originRef,
      warnings: [
        `Base ${baseBranch} is behind ${originRef}; branching from ${originRef}.`,
      ],
    };
  }
  return {
    ref: originRef,
    warnings: [
      `Local ${baseBranch} has diverged from ${originRef}; branching from ${originRef}.`,
    ],
  };
}

async function runDirectoryExists(repoRoot: string, runId: string): Promise<boolean> {
  try {
    await access(runDirectory(repoRoot, runId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function assertRunIdAvailable(repoRoot: string, runId: string): Promise<void> {
  if (await runDirectoryExists(repoRoot, runId)) {
    throw new Error(
      `Run ${runId} already exists at ${runDirectory(repoRoot, runId)}; remove it before restarting.`
    );
  }
}

/** First line of the prompt, trimmed to a short title. */
function titleFromPrompt(prompt: string): string {
  const firstLine = (prompt.split(/\r?\n/, 1)[0] ?? "").trim();
  return firstLine.slice(0, MAX_TITLE_CHARS).trim() || "loopsync task";
}

function slugForRunId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/g, "");
  return slug || "task";
}

/** `task-<slug>`, then `-2`, `-3`, ... until the run directory is free. */
async function availablePromptRunId(repoRoot: string, title: string): Promise<string> {
  const base = `task-${slugForRunId(title)}`;
  let candidate = base;
  for (let suffix = 2; suffix <= 1000; suffix += 1) {
    if (!(await runDirectoryExists(repoRoot, candidate))) {
      return candidate;
    }
    candidate = `${base}-${suffix}`;
  }
  throw new Error(`Could not find a free run id for ${base}.`);
}

function extractCriteria(body: string): string[] {
  const criteria = body
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*[-*]\s*\[[ xX]\]\s+(.+?)\s*$/)?.[1])
    .filter((value): value is string => Boolean(value));
  return criteria;
}

function renderSpec(input: {
  runId: string;
  issueNumber?: number;
  baseSha: string;
  title: string;
  url?: string;
  body: string;
  criteria: string[];
}): string {
  const criteriaIds = input.criteria.map((_, index) => `AC-${index + 1}`);
  const criteriaLines = input.criteria.map(
    (criterion, index) => `${index + 1}. **${criteriaIds[index]}** — ${criterion}`
  );
  return [
    "---",
    `run_id: ${input.runId}`,
    ...(input.issueNumber !== undefined ? [`issue_number: ${input.issueNumber}`] : []),
    `base_sha: ${input.baseSha}`,
    `criteria_ids: [${criteriaIds.join(", ")}]`,
    "---",
    "",
    `# ${input.title}`,
    "",
    input.issueNumber !== undefined
      ? `Issue: ${input.url || `#${input.issueNumber}`}`
      : `Request: ${input.title}`,
    "",
    "## Context",
    "",
    input.body.trim() || "_No request body was provided._",
    "",
    "## Acceptance Criteria",
    "",
    ...criteriaLines,
    "",
    "`SPEC.md` is immutable after `loopsync start`. Change tasks, not criteria.",
    "",
  ].join("\n");
}

export interface LayoutDecision {
  layout: RunLayout;
  /** In-place only: the linked worktree root, its current branch, and its HEAD. */
  checkout?: { path: string; branch: string; headSha: string };
  /** Why in-place was not picked (auto mode only). */
  reason?: string;
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await gitOutput(cwd, args)).trim();
  } catch {
    return null;
  }
}

/**
 * Pick the run layout for the checkout at `cwd`. In-place needs every condition: a linked
 * worktree that loopsync did not create, a clean working tree, and HEAD on a named branch that
 * is not the base branch. "auto" falls back to sibling; explicit "in-place" throws and names
 * the failed condition.
 */
export async function resolveStartLayout(
  repoRoot: string,
  cwd: string,
  requested: "auto" | "in-place" | "sibling",
  baseBranch: string
): Promise<LayoutDecision> {
  if (requested === "sibling") {
    return { layout: "sibling" };
  }
  const checkPlace = async (): Promise<LayoutDecision | string> => {
    const toplevel = await tryGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (!toplevel) {
      return `${cwd} is not inside a git working tree`;
    }
    const path = await realpath(toplevel);
    const layout = await detectWorktreeLayout(path);
    if (!layout.linked) {
      return `${path} is the main checkout, not a linked worktree`;
    }
    const managedRoot = join(await realpath(repoRoot), ".loopsync", "worktrees");
    const fromManaged = relative(managedRoot, path);
    if (fromManaged === "" || (!fromManaged.startsWith("..") && !isAbsolute(fromManaged))) {
      return `${path} is a loopsync-managed worktree, not a user linked worktree`;
    }
    // Run state may live inside this checkout; keep .loopsync/ out of the clean check.
    await ensureLoopsyncGitignored(path);
    const status = await gitOutput(path, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.trim() !== "") {
      return `the working tree at ${path} is not clean`;
    }
    const branch = await tryGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (!branch) {
      return `HEAD in ${path} is detached, not on a named branch`;
    }
    if (branch === baseBranch) {
      return `HEAD in ${path} is on the base branch ${baseBranch}`;
    }
    const headSha = (await gitOutput(path, ["rev-parse", "HEAD"])).trim();
    return { layout: "in-place", checkout: { path, branch, headSha } };
  };
  const result = await checkPlace();
  if (typeof result !== "string") {
    return result;
  }
  if (requested === "in-place") {
    throw new Error(`Cannot start with layout "in-place": ${result}.`);
  }
  return { layout: "sibling", reason: result };
}

export const startAction = defineAction({
  name: "start",
  description:
    "Start a run from a GitHub issue or a natural-language prompt, create an isolated worktree, " +
    'and initialize .loopsync run state. Pass exactly one of issue or prompt. On the CLI, criteria ' +
    "takes a JSON array string: --criteria '[\"first criterion\",\"second criterion\"]'.",
  inputSchema: startInputSchema,
  async handler(input, ctx): Promise<StartResult> {
    const repoRoot = ctx.repoRoot;
    const hasIssue = input.issue !== undefined;
    const hasPrompt = input.prompt !== undefined;
    if (hasIssue === hasPrompt) {
      throw new Error(
        hasIssue
          ? "start accepts exactly one of `issue` or `prompt`, not both."
          : "start requires one of `issue` (GitHub issue number) or `prompt` (natural-language request)."
      );
    }

    const promptTitle =
      input.prompt === undefined ? undefined : input.title ?? titleFromPrompt(input.prompt);

    const explicitRunId = input.runId ?? ctx.runId;
    let runId: string;
    if (explicitRunId !== undefined) {
      runId = explicitRunId;
      await assertRunIdAvailable(repoRoot, runId);
    } else if (input.issue !== undefined) {
      runId = `issue-${input.issue}`;
      await assertRunIdAvailable(repoRoot, runId);
    } else {
      runId = await availablePromptRunId(repoRoot, promptTitle ?? "loopsync task");
    }

    const loadedConfig = await loadLoopsyncConfig(repoRoot);
    const config = loadedConfig ?? DEFAULT_LOOPSYNC_CONFIG;
    let issue: IssueDetails | null = null;
    let issueDefaultBranch: string | undefined;
    if (input.issue !== undefined) {
      // Issue mode keeps gh: it needs both the issue and the remote default branch.
      issueDefaultBranch = (await checkAuthAndRepo(repoRoot)).defaultBranch;
    }
    if (input.pr) {
      await assertNotCrossRepoPr(repoRoot, input.pr);
    }
    if (input.issue !== undefined) {
      issue = await fetchIssue(repoRoot, input.issue);
    }

    const requestedBase = (
      input.base ??
      (issueDefaultBranch ??
        (await resolveDefaultBranch(repoRoot, loadedConfig?.project.defaultBranch)))
    ).replace(/^origin\//, "");
    // A commit SHA as base: record a local branch that contains it, so land and clean
    // have a branch to merge into. The worktree still starts from the SHA itself.
    const resolvedBase = await resolveBaseBranch(
      repoRoot,
      requestedBase,
      loadedConfig?.project.defaultBranch ?? null
    );
    const baseBranch = resolvedBase.branch;
    const baseRef = resolvedBase.baseRef;
    const layoutDecision = await resolveStartLayout(
      repoRoot,
      ctx.cwd ?? repoRoot,
      input.layout ?? "auto",
      baseBranch
    );
    const warnings: string[] = [];
    // Repo-owned loopsync files move forward with the installed version, but only in
    // a clean checkout of the base branch so no user work is mixed into the commit.
    try {
      const synced = await syncRepoFiles(repoRoot, baseBranch);
      warnings.push(...synced.warnings);
    } catch (error) {
      warnings.push(`Could not check loopsync files in this repo: ${errorMessage(error)}`);
    }
    const layout = layoutDecision.layout;
    let worktree: { path: string; branch: string; baseSha: string };
    let basePlan: ResolvedBaseRef;
    if (layoutDecision.checkout) {
      // In-place: the user's linked worktree is the candidate. No worktree is created, and
      // nothing is written into the checkout, so it stays clean.
      const { checkout } = layoutDecision;
      worktree = { path: checkout.path, branch: checkout.branch, baseSha: checkout.headSha };
      basePlan = { ref: checkout.headSha, warnings: [] };
    } else {
      const branchName = issue ? `loopsync/issue-${issue.number}` : `loopsync/${runId}`;
      basePlan = baseRef
        ? { ref: baseRef, warnings: [] as string[] }
        : await resolveBaseRef(repoRoot, baseBranch);
      worktree = await createWorktree(repoRoot, branchName, basePlan.ref, runId);
      await setupWorktree(repoRoot, worktree.path, config, await detectProject(repoRoot), {
        logDir: join(runDirectory(repoRoot, runId), "logs"),
        maxChars: config.circuitBreakers.toolOutputMaxChars,
      });
    }

    let criteria: string[];
    if (input.criteria !== undefined && input.criteria.length > 0) {
      criteria = input.criteria;
    } else if (issue) {
      const extracted = extractCriteria(issue.body);
      criteria =
        extracted.length > 0
          ? extracted
          : [`Issue #${issue.number} requirements are implemented and verified`];
    } else {
      criteria = ["The request is implemented and verified"];
    }

    const title = issue?.title ?? promptTitle ?? "loopsync task";
    const body = issue ? issue.body : input.prompt ?? "";
    const spec = renderSpec({
      runId,
      ...(issue ? { issueNumber: issue.number, url: issue.url } : {}),
      baseSha: worktree.baseSha,
      title,
      body,
      criteria,
    });
    const specPath = join(runDirectory(repoRoot, runId), "SPEC.md");
    await writeFileAtomic(specPath, spec);

    const tasks: TasksJson = {
      runId,
      specSha256: createHash("sha256").update(spec).digest("hex"),
      baseBranch,
      currentWave: 0,
      budget: {
        maxTurnsPerTask: config.circuitBreakers.maxTurnsPerTask,
        maxTaskWallClockSec: config.circuitBreakers.maxTaskWallClockSec,
        maxRunWallClockSec: config.circuitBreakers.maxRunWallClockSec,
        maxRunUsd: config.circuitBreakers.maxRunUsd,
      },
      // Seed one task from the issue or request when no plan exists yet. `loops` relies on
      // this to run a single wave without an external planner.
      tasks: [
        {
          id: "T1",
          wave: 0,
          title,
          dependsOn: [],
          ownedPaths: [],
          status: "pending",
          attempts: 0,
          failureHashes: [],
          commitSha: null,
        },
      ],
    };
    const tasksFile = await writeTasks(repoRoot, runId, tasks);
    const executionFile = await writeExecutionMd(repoRoot, runId, tasks);

    const now = new Date().toISOString();
    const state: RunState = {
      runId,
      ...(issue ? { issueNumber: issue.number } : {}),
      baseBranch,
      ...(baseRef ? { baseRef } : {}),
      baseSha: worktree.baseSha,
      worktreePath: worktree.path,
      branch: worktree.branch,
      layout,
      specSha256: tasks.specSha256,
      status: "initialized",
      currentWave: 0,
      ciReruns: [],
      createdAt: now,
      updatedAt: now,
    };
    const stateFile = await writeRunState(repoRoot, runId, state);

    // Start never writes into the user's checkout. Missing skills are only an advisory.
    warnings.push(...basePlan.warnings);
    try {
      const missing = await missingBundledSkills(repoRoot);
      if (missing.length > 0) {
        warnings.push(missingBundledSkillsWarning(missing));
      }
    } catch (error) {
      warnings.push(`Could not check bundled skills: ${errorMessage(error)}`);
    }

    return {
      runId,
      title,
      ...(issue
        ? {
            issue: {
              number: issue.number,
              title: issue.title,
              url: issue.url,
              labels: issue.labels,
            },
          }
        : {}),
      branch: worktree.branch,
      baseBranch,
      ...(baseRef ? { baseRef } : {}),
      baseSha: worktree.baseSha,
      worktreePath: worktree.path,
      layout,
      specPath,
      tasksPath: tasksFile,
      executionPath: executionPath(repoRoot, runId),
      statePath: stateFile,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
});
