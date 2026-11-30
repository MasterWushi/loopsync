import type { Stats } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitOutput } from "../git/drift.js";
import { installBundledSkills } from "../harnesses/skills.js";
import { writeFileAtomic } from "../state/store.js";
import { VERSION } from "../version.js";
import {
  LOOPSYNC_BLOCK_END,
  LOOPSYNC_BLOCK_START,
  commitInitFiles,
  planManagedBlock,
  type InitCommitResult,
} from "./init.js";

export const REPO_SYNC_COMMIT_PREFIX = "chore: update loopsync files to";

const MANAGED_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface RepoSyncResult {
  warnings: string[];
  updated: string[];
  commitSha: string | null;
}

export interface RepoSyncOptions {
  /** Defaults to the running loopsync version. Tests override it. */
  version?: string;
  /** Override the bundled skills source root. Tests use this. */
  sourceRoot?: string;
  /** Test seam; defaults to `commitInitFiles`. */
  commitFiles?: (
    repoRoot: string,
    paths: string[],
    warnings: string[],
    message: string
  ) => Promise<InitCommitResult>;
}

type ManagedPlan =
  | {
      kind: "write";
      writePath: string;
      reportPath: string;
      content: string;
      warning?: string;
    }
  | { kind: "warning"; message: string }
  | null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Replace an existing managed block only. A file without both markers is left
 * alone: `start` never adds the block (that is `init`'s job).
 */
async function planManagedWrite(
  repoRoot: string,
  repoRootReal: string,
  relativePath: string
): Promise<ManagedPlan> {
  const target = join(repoRoot, relativePath);
  const stats = await lstatOrNull(target);
  if (!stats) {
    return null;
  }

  let writePath = target;
  let reportPath = relativePath;
  if (stats.isSymbolicLink()) {
    let real: string;
    try {
      real = await realpath(target);
    } catch (error) {
      return {
        kind: "warning",
        message: `${relativePath} is a symlink that cannot be resolved (${errorMessage(error)}); left it unchanged.`,
      };
    }
    if (!isInsideRoot(repoRootReal, real)) {
      return {
        kind: "warning",
        message: `${relativePath} is a symlink outside the repository; left it unchanged.`,
      };
    }
    writePath = real;
    reportPath = relative(repoRootReal, real).split(sep).join("/");
  }

  const existing = await readFile(writePath, "utf8");
  const start = existing.indexOf(LOOPSYNC_BLOCK_START);
  const end = existing.indexOf(LOOPSYNC_BLOCK_END);
  if (start === -1 || end === -1 || end < start) {
    return null;
  }
  const plan = planManagedBlock(existing);
  if (plan.warning) {
    return { kind: "warning", message: `${relativePath}: ${plan.warning}` };
  }
  if (plan.status === "skipped") {
    return null;
  }
  return { kind: "write", writePath, reportPath, content: plan.content };
}

/**
 * Bring the repo's bundled skills and existing managed blocks up to the running
 * version. The main checkout must be clean and on `baseBranch`; only the changed
 * files are committed, and nothing is pushed. Never adds files that init would
 * create in a repo that has not run init.
 */
export async function syncRepoFiles(
  repoRoot: string,
  baseBranch: string,
  options: RepoSyncOptions = {}
): Promise<RepoSyncResult> {
  const version = options.version ?? VERSION;
  const warnings: string[] = [];
  const repoRootReal = await realpath(resolve(repoRoot)).catch(() => resolve(repoRoot));

  const skillsRoot = join(repoRoot, ".agents", "skills");
  const hasSkills = Boolean(await lstatOrNull(skillsRoot));
  const dryRun = await installBundledSkills(repoRoot, {
    dryRun: true,
    claude: false,
    ...(options.sourceRoot ? { sourceRoot: options.sourceRoot } : {}),
  });
  const outdatedSkills = hasSkills
    ? dryRun.files.filter((file) => file.status !== "skipped")
    : [];

  const managedPlans: ManagedPlan[] = [];
  for (const relativePath of MANAGED_FILES) {
    managedPlans.push(await planManagedWrite(repoRoot, repoRootReal, relativePath));
  }
  const managedWrites = managedPlans.filter(
    (plan): plan is Extract<ManagedPlan, { kind: "write" }> =>
      plan !== null && plan.kind === "write"
  );
  for (const plan of managedPlans) {
    if (plan && plan.kind === "warning") {
      warnings.push(plan.message);
    }
  }

  if (outdatedSkills.length === 0 && managedWrites.length === 0) {
    return { warnings, updated: [], commitSha: null };
  }

  let dirty = "";
  let branch = "";
  try {
    dirty = (await gitOutput(repoRoot, ["status", "--porcelain"])).trim();
    branch = (await gitOutput(repoRoot, ["branch", "--show-current"])).trim();
  } catch (error) {
    throw new Error(`Could not inspect the repository before syncing loopsync files: ${errorMessage(error)}`);
  }
  if (dirty || branch !== baseBranch) {
    warnings.push(
      `loopsync files in this repo are older than the installed loopsync v${version}; ` +
        `they update on the next start from a clean ${baseBranch} checkout, or run init.`
    );
    return { warnings, updated: [], commitSha: null };
  }

  try {
    const installed = hasSkills
      ? await installBundledSkills(repoRoot, {
          claude: false,
          ...(options.sourceRoot ? { sourceRoot: options.sourceRoot } : {}),
        })
      : { files: [], warnings: [] };
    warnings.push(...installed.warnings);
    const updated: string[] = [];
    for (const file of installed.files) {
      if (file.status !== "skipped") {
        updated.push(file.path);
      }
    }

    const writtenPaths = new Set<string>();
    for (const plan of managedWrites) {
      if (writtenPaths.has(plan.writePath)) {
        continue;
      }
      writtenPaths.add(plan.writePath);
      await writeFileAtomic(plan.writePath, plan.content);
      updated.push(plan.reportPath);
    }

    const paths = [...new Set(updated)];
    if (paths.length === 0) {
      return { warnings, updated: [], commitSha: null };
    }

    const commitFiles = options.commitFiles ?? commitInitFiles;
    const commit = await commitFiles(
      repoRoot,
      paths,
      warnings,
      `${REPO_SYNC_COMMIT_PREFIX} v${version}`
    );
    if (commit.committed && commit.sha) {
      warnings.push(
        `Updated loopsync files in this repo to v${version} (commit ${commit.sha.slice(0, 7)}).`
      );
      return { warnings, updated: commit.paths, commitSha: commit.sha };
    }
    warnings.push(
      `loopsync files updated locally to v${version}, but they were not committed (ignored paths or nothing changed).`
    );
    return { warnings, updated: [], commitSha: null };
  } catch (error) {
    warnings.push(`Could not update loopsync files in this repo: ${errorMessage(error)}`);
    return { warnings, updated: [], commitSha: null };
  }
}
