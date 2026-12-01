import { execFile } from "node:child_process";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class WorktreeGuardError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "WorktreeGuardError";
  }
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  baseRef: string;
  baseSha: string;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** `owner:branch` -> `branch`; also trims whitespace. */
export function stripOwnerPrefix(branch: string): string {
  const trimmed = branch.trim();
  const separator = trimmed.indexOf(":");
  return separator >= 0 ? trimmed.slice(separator + 1).trim() : trimmed;
}

export function assertNonEmptyBranch(branch: string, context = "branch"): string {
  const normalized = stripOwnerPrefix(branch);
  if (!normalized) {
    throw new WorktreeGuardError(
      `Refusing to continue: ${context} is empty. Detached HEAD or missing --head filter would drop safety checks.`
    );
  }
  return normalized;
}

function assertSafeSegment(value: string, label: string): string {
  if (!value || value === "." || value === ".." || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new WorktreeGuardError(
      `${label} must match [A-Za-z0-9._-]+ (got ${JSON.stringify(value)})`
    );
  }
  return value;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function hasRemote(repoRoot: string, remote: string): Promise<boolean> {
  try {
    const remotes = await runGit(repoRoot, ["remote"]);
    return remotes.split("\n").map((line) => line.trim()).includes(remote);
  } catch {
    return false;
  }
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure `.loopsync/` is ignored without editing tracked files: when the repo does not
 * already ignore it, append it to the untracked `<git-common-dir>/info/exclude`.
 */
export async function ensureLoopsyncGitignored(repoRoot: string): Promise<void> {
  try {
    await runGit(repoRoot, ["check-ignore", "-q", ".loopsync/"]);
    return; // Already ignored (by .gitignore, info/exclude, or a global excludes file).
  } catch {
    // Not ignored yet.
  }
  const commonDir = (
    await runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).trim();
  const excludePath = join(commonDir, "info", "exclude");
  let content = "";
  try {
    content = await readFile(excludePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await mkdir(dirname(excludePath), { recursive: true });
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  await writeFile(excludePath, `${content}${separator}.loopsync/\n`, "utf8");
}

/**
 * Create an isolated worktree at `.loopsync/worktrees/<runId>` from `baseRef`.
 * Fetches `origin` first when the repo has one, and configures zdiff3 + rerere.
 */
export async function createWorktree(
  repoRoot: string,
  branchName: string,
  baseRef: string,
  runId: string
): Promise<WorktreeInfo> {
  const branch = assertNonEmptyBranch(branchName, "worktree branch");
  const safeRunId = assertSafeSegment(runId, "runId");
  const safeBaseRef = baseRef.trim();
  if (!safeBaseRef) {
    throw new WorktreeGuardError("createWorktree requires a non-empty baseRef");
  }

  // A raw commit SHA exists locally (for example, the candidate HEAD) and cannot be fetched
  // by name from the remote; only branch/tag refs need a fetch first.
  const fullSha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(safeBaseRef);
  if (!fullSha && (await hasRemote(repoRoot, "origin"))) {
    const fetchRef = safeBaseRef.startsWith("origin/")
      ? safeBaseRef.slice("origin/".length)
      : safeBaseRef;
    await runGit(repoRoot, ["fetch", "origin", fetchRef]);
  }

  const baseSha = (await runGit(repoRoot, ["rev-parse", safeBaseRef])).trim();
  if (!baseSha) {
    throw new WorktreeGuardError(`Could not resolve baseRef ${safeBaseRef}`);
  }

  await ensureLoopsyncGitignored(repoRoot);
  const worktreePath = join(repoRoot, ".loopsync", "worktrees", safeRunId);
  await mkdir(join(repoRoot, ".loopsync", "worktrees"), { recursive: true });

  if (await pathExists(worktreePath)) {
    throw new WorktreeGuardError(`Worktree path already exists: ${worktreePath}`);
  }

  if (await branchExists(repoRoot, branch)) {
    await runGit(repoRoot, ["worktree", "add", worktreePath, branch]);
  } else {
    await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseSha]);
  }

  await runGit(worktreePath, ["config", "merge.conflictStyle", "zdiff3"]);
  await runGit(worktreePath, ["config", "rerere.enabled", "true"]);

  return { path: worktreePath, branch, baseRef: safeBaseRef, baseSha };
}

/** Assert that `cwd` is the root of the expected worktree (workers must not escape). */
export async function assertInsideWorktree(
  cwd: string,
  expectedWorktreePath: string
): Promise<void> {
  const toplevel = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
  if (!toplevel) {
    throw new WorktreeGuardError(`No git toplevel found for ${cwd}`);
  }
  const [actual, expected] = await Promise.all([
    realpath(resolve(toplevel)),
    realpath(resolve(expectedWorktreePath)),
  ]);
  if (actual !== expected) {
    throw new WorktreeGuardError(
      `Refusing to operate outside the run worktree: cwd resolves to ${actual}, expected ${expected}`
    );
  }
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  force = false
): Promise<void> {
  const args = ["worktree", "remove"];
  if (force) {
    args.push("--force");
  }
  args.push(worktreePath);
  await runGit(repoRoot, args);
}

/** Ref namespace that keeps a run's worker commits after the worker branch is deleted. */
export function runRefPrefix(runId: string): string {
  return `refs/loopsync/${runId}/`;
}

/**
 * Make `value` a safe single git ref path segment: characters outside `[A-Za-z0-9._-]`
 * become `-`, `..` runs collapse, and leading `.`/`-` and trailing `.`/`.lock` are removed.
 * Throws when nothing safe is left.
 */
export function refSegment(value: string, context = "ref segment"): string {
  let segment = value
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+/, "");
  for (;;) {
    const next = segment.replace(/\.lock$/i, "").replace(/\.+$/, "");
    if (next === segment) break;
    segment = next;
  }
  if (!segment || segment === "@") {
    throw new WorktreeGuardError(`Cannot build a git ref from ${context} ${JSON.stringify(value)}.`);
  }
  return segment;
}

/** `refs/loopsync/<runId>/<taskId>/a<attempt>`: one worker attempt's saved commits. */
export function workerRefName(runId: string, taskId: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new WorktreeGuardError(`Invalid worker attempt number ${attempt} for task ${taskId}.`);
  }
  return `${runRefPrefix(runId)}${refSegment(taskId, "task id")}/a${attempt}`;
}

async function readRef(repoRoot: string, ref: string): Promise<string | null> {
  try {
    const oid = (await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", ref])).trim();
    return oid || null;
  } catch {
    return null;
  }
}

/**
 * Point a new ref at `oid` without ever overwriting an existing ref. Tries `ref`, then
 * `ref-2`, `ref-3`, ... and creates the first free name (create-only `update-ref` with a zero
 * old oid). A candidate that already points at `oid` is reused. Returns the ref used.
 */
export async function createRefNoOverwrite(
  repoRoot: string,
  ref: string,
  oid: string,
  maxSuffix = 100
): Promise<string> {
  const zero = "0".repeat(oid.length);
  for (let n = 1; n <= maxSuffix; n++) {
    const candidate = n === 1 ? ref : `${ref}-${n}`;
    const existing = await readRef(repoRoot, candidate);
    if (existing === oid) {
      return candidate;
    }
    if (existing) {
      continue;
    }
    try {
      await runGit(repoRoot, ["update-ref", "--no-deref", candidate, oid, zero]);
      return candidate;
    } catch {
      // Created concurrently (or name conflict): try the next suffix.
    }
  }
  throw new WorktreeGuardError(`No free ref name for ${ref} after ${maxSuffix} tries.`);
}

/** Delete every `refs/loopsync/<runId>/*` ref. Returns the deleted ref names. */
export async function deleteRunRefs(repoRoot: string, runId: string): Promise<string[]> {
  const refs = (
    await runGit(repoRoot, ["for-each-ref", "--format=%(refname)", runRefPrefix(runId)])
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const ref of refs) {
    await runGit(repoRoot, ["update-ref", "-d", ref]);
  }
  return refs;
}

export interface WorktreeLayout {
  /** True when `cwd` is inside a linked worktree (`git worktree add`), not the main checkout. */
  linked: boolean;
  /** Absolute per-worktree git dir (`git rev-parse --absolute-git-dir`). */
  gitDir: string;
  /** Absolute shared git dir (`git rev-parse --git-common-dir`). */
  commonDir: string;
}

/**
 * Detect whether `cwd` is in a linked worktree: its git dir differs from the common git dir.
 * In the main checkout both resolve to the same `.git` directory.
 */
export async function detectWorktreeLayout(cwd: string): Promise<WorktreeLayout> {
  const [gitDirRaw, commonDirRaw] = await Promise.all([
    runGit(cwd, ["rev-parse", "--absolute-git-dir"]),
    runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const gitDir = await realpath(resolve(cwd, gitDirRaw.trim()));
  const commonDir = await realpath(resolve(cwd, commonDirRaw.trim()));
  return { linked: gitDir !== commonDir, gitDir, commonDir };
}

/**
 * Resolve the main repository root, also when `cwd` is inside a linked worktree.
 * Run state lives under the main repo's `.loopsync/`, never inside a worktree.
 */
export async function resolveRepoRoot(cwd: string): Promise<string> {
  try {
    const commonDir = (
      await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).trim();
    return commonDir.endsWith("/.git") ? dirname(commonDir) : cwd;
  } catch {
    return cwd;
  }
}
