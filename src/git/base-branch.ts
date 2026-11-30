import { DEFAULT_LOOPSYNC_CONFIG, loadLoopsyncConfig } from "../adapters/detector.js";
import { resolveDefaultBranch } from "./default-branch.js";
import { currentBranchName, gitOutput, isAncestorRef, refExists } from "./drift.js";

const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export class BaseBranchError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "BaseBranchError";
  }
}

export interface ResolvedBaseBranch {
  /** A local branch name that contains the base. */
  branch: string;
  /** The original base value when it was a commit SHA. */
  baseRef?: string;
}

/**
 * True when `base` is a commit SHA and not a branch name. A branch that happens to look
 * like hex (local or on origin) stays a branch.
 */
export async function isCommitSha(repoRoot: string, base: string): Promise<boolean> {
  if (!SHA_PATTERN.test(base)) {
    return false;
  }
  if (
    (await refExists(repoRoot, `refs/heads/${base}`)) ||
    (await refExists(repoRoot, `refs/remotes/origin/${base}`))
  ) {
    return false;
  }
  return refExists(repoRoot, base);
}

/**
 * Resolve a run base to a local branch name. A branch name is returned as is (without
 * `origin/`). A commit SHA resolves to the current branch of the main checkout when it
 * contains the SHA, else to the configured default branch when it contains the SHA.
 * Throws BaseBranchError when no such branch exists.
 */
export async function resolveBaseBranch(
  repoRoot: string,
  base: string,
  configuredDefault?: string | null
): Promise<ResolvedBaseBranch> {
  const name = base.replace(/^origin\//, "");
  if (!(await isCommitSha(repoRoot, name))) {
    return { branch: name };
  }
  const sha = (await gitOutput(repoRoot, ["rev-parse", `${name}^{commit}`])).trim();
  const candidates: string[] = [];
  try {
    const current = await currentBranchName(repoRoot);
    if (current) {
      candidates.push(current);
    }
  } catch {
    // Detached or not a repo: fall through to the default branch.
  }
  let defaultBranch = configuredDefault ?? undefined;
  if (defaultBranch === undefined) {
    try {
      defaultBranch = ((await loadLoopsyncConfig(repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG).project
        .defaultBranch ?? undefined;
    } catch {
      defaultBranch = undefined;
    }
  }
  const resolvedDefault = (await resolveDefaultBranch(repoRoot, defaultBranch)).replace(
    /^origin\//,
    ""
  );
  if (!candidates.includes(resolvedDefault)) {
    candidates.push(resolvedDefault);
  }
  for (const candidate of candidates) {
    if (
      (await refExists(repoRoot, `refs/heads/${candidate}`)) &&
      (await isAncestorRef(repoRoot, sha, `refs/heads/${candidate}`))
    ) {
      return { branch: candidate, baseRef: name };
    }
  }
  throw new BaseBranchError(
    `Base ${name} is a commit, and no local branch contains it ` +
      `(checked ${candidates.join(", ")}). Check out a branch that contains ${name}, ` +
      "or pass a branch name as base."
  );
}
