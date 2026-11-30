import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRepoRoot } from "../src/git/worktree.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("resolveRepoRoot", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(removeTempDir));
  });

  it("returns the main repo root from the repo and from a linked worktree", async () => {
    const repo = await realpath(await makeTempDir());
    dirs.push(repo);
    await initRepo(repo);
    await writeFixture(repo, "a.txt", "a\n");
    await git(repo, ["add", "."]);
    await gitCommit(repo, "init");
    const wt = join(repo, ".loopsync", "worktrees", "run-1");
    await git(repo, ["worktree", "add", "-q", "-b", "wt", wt]);

    expect(await resolveRepoRoot(repo)).toBe(repo);
    expect(await resolveRepoRoot(wt)).toBe(repo);
  });

  it("falls back to cwd outside a git repo", async () => {
    const dir = await makeTempDir();
    dirs.push(dir);
    expect(await resolveRepoRoot(dir)).toBe(dir);
  });
});
