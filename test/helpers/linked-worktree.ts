import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { git, gitCommit, initRepo, writeFixture } from "../helpers.js";

export interface LinkedWorktreeRepo {
  /** Main checkout, on `main`. */
  repo: string;
  /** Linked worktree made with `git worktree add`, on `branch`. */
  linked: string;
  branch: string;
}

/**
 * Make a temp repo under `root` with one commit on `main` and a linked worktree on a new
 * feature branch. Paths are real paths, so they compare equal to git's output.
 */
export async function makeLinkedWorktreeRepo(
  root: string,
  branch = "feature/linked"
): Promise<LinkedWorktreeRepo> {
  const repoPath = join(root, "repo");
  await initRepo(repoPath);
  await writeFixture(repoPath, "README.md", "hello\n");
  await git(repoPath, ["add", "-A"]);
  await gitCommit(repoPath, "base");
  const linkedPath = join(root, "linked");
  await git(repoPath, ["worktree", "add", "-b", branch, linkedPath, "main"]);
  return { repo: await realpath(repoPath), linked: await realpath(linkedPath), branch };
}
