import { currentBranchName, gitOutput, refExists } from "./drift.js";

const CONVENTIONAL_BRANCHES = ["main", "master"] as const;

/**
 * Detect the repository's default branch from git alone, in a fixed order:
 * 1. `refs/remotes/origin/HEAD` (with `origin/` stripped)
 * 2. `refs/remotes/origin/main`, then `refs/remotes/origin/master`
 * 3. `refs/heads/main`, then `refs/heads/master`
 * 4. the current branch (last resort only)
 * Returns `main` when git gives no answer (not a repo, detached HEAD, no branches).
 */
export async function detectDefaultBranch(cwd: string): Promise<string> {
  try {
    const remoteHead = (
      await gitOutput(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
    ).trim();
    if (remoteHead) {
      return remoteHead.replace(/^origin\//, "");
    }
  } catch {
    // origin/HEAD is unset, or this is not a git repo.
  }
  for (const prefix of ["refs/remotes/origin/", "refs/heads/"]) {
    for (const name of CONVENTIONAL_BRANCHES) {
      if (await refExists(cwd, `${prefix}${name}`)) {
        return name;
      }
    }
  }
  try {
    const branch = await currentBranchName(cwd);
    if (branch) {
      return branch;
    }
  } catch {
    // Not a git repo.
  }
  return "main";
}

/**
 * The base branch every action compares against. An explicit `project.defaultBranch`
 * from a loopsync config file wins; otherwise fall back to `detectDefaultBranch`.
 */
export async function resolveDefaultBranch(
  cwd: string,
  configured: string | null | undefined
): Promise<string> {
  return configured || detectDefaultBranch(cwd);
}
