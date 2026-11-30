import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { DEFAULT_LOOPSYNC_CONFIG, detectProject, loadLoopsyncConfig } from "../adapters/detector.js";
import { assertNotCrossRepoPr, checkAuthAndRepo, fetchIssue } from "../git/github.js";
import { setupWorktree } from "../git/worktree-setup.js";
import { createWorktree } from "../git/worktree.js";
import { missingBundledSkills, missingBundledSkillsWarning } from "../harnesses/skills.js";
import {
  executionPath,
  runDirectory,
  writeExecutionMd,
  writeFileAtomic,
  writeRunState,
  writeTasks,
  type RunState,
  type TasksJson,
} from "../state/store.js";

export const startInputSchema = z
  .object({
    issue: z.coerce.number().int().positive(),
    base: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    pr: z.coerce.number().int().positive().optional(),
  })
  .strict();

export interface StartResult {
  runId: string;
  issue: { number: number; title: string; url: string; labels: string[] };
  branch: string;
  baseBranch: string;
  baseSha: string;
  worktreePath: string;
  specPath: string;
  tasksPath: string;
  executionPath: string;
  statePath: string;
  /** Non-fatal advisories, for example bundled skills missing from the repo. */
  warnings?: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  issueNumber: number;
  baseSha: string;
  title: string;
  url: string;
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
    `issue_number: ${input.issueNumber}`,
    `base_sha: ${input.baseSha}`,
    `criteria_ids: [${criteriaIds.join(", ")}]`,
    "---",
    "",
    `# ${input.title}`,
    "",
    `Issue: ${input.url || `#${input.issueNumber}`}`,
    "",
    "## Context",
    "",
    input.body.trim() || "_No issue body was provided._",
    "",
    "## Acceptance Criteria",
    "",
    ...criteriaLines,
    "",
    "`SPEC.md` is immutable after `loopsync start`. Change tasks, not criteria.",
    "",
  ].join("\n");
}

export const startAction = defineAction({
  name: "start",
  description:
    "Fetch a GitHub issue, create an isolated worktree, and initialize .loopsync run state.",
  inputSchema: startInputSchema,
  async handler(input, ctx): Promise<StartResult> {
    const repoRoot = ctx.repoRoot;
    const runId = input.runId ?? ctx.runId ?? `issue-${input.issue}`;

    const runDir = runDirectory(repoRoot, runId);
    try {
      await access(runDir);
      throw new Error(`Run ${runId} already exists at ${runDir}; remove it before restarting.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    const repo = await checkAuthAndRepo(repoRoot);
    if (input.pr) {
      await assertNotCrossRepoPr(repoRoot, input.pr);
    }
    const issue = await fetchIssue(repoRoot, input.issue);
    const config = (await loadLoopsyncConfig(repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;

    const baseBranch = (input.base ?? repo.defaultBranch).replace(/^origin\//, "");
    const worktree = await createWorktree(
      repoRoot,
      `loopsync/issue-${issue.number}`,
      `origin/${baseBranch}`,
      runId
    );
    await setupWorktree(repoRoot, worktree.path, config, await detectProject(repoRoot), {
      logDir: join(runDir, "logs"),
      maxChars: config.circuitBreakers.toolOutputMaxChars,
    });

    const extracted = extractCriteria(issue.body);
    const criteria =
      extracted.length > 0
        ? extracted
        : [`Issue #${issue.number} requirements are implemented and verified`];
    const spec = renderSpec({
      runId,
      issueNumber: issue.number,
      baseSha: worktree.baseSha,
      title: issue.title,
      url: issue.url,
      body: issue.body,
      criteria,
    });
    const specPath = join(runDir, "SPEC.md");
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
      // Seed one task from the issue when no plan exists yet. `loops` relies on this to
      // run a single wave without an external planner.
      tasks: [
        {
          id: "T1",
          wave: 0,
          title: issue.title,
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
      issueNumber: issue.number,
      baseBranch,
      baseSha: worktree.baseSha,
      worktreePath: worktree.path,
      specSha256: tasks.specSha256,
      status: "initialized",
      currentWave: 0,
      ciReruns: [],
      createdAt: now,
      updatedAt: now,
    };
    const stateFile = await writeRunState(repoRoot, runId, state);

    // Start never writes into the user's checkout. Missing skills are only an advisory.
    const warnings: string[] = [];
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
      issue: { number: issue.number, title: issue.title, url: issue.url, labels: issue.labels },
      branch: worktree.branch,
      baseBranch,
      baseSha: worktree.baseSha,
      worktreePath: worktree.path,
      specPath,
      tasksPath: tasksFile,
      executionPath: executionPath(repoRoot, runId),
      statePath: stateFile,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
});
