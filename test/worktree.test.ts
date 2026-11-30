import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertInsideWorktree,
  assertNonEmptyBranch,
  createRefNoOverwrite,
  createWorktree,
  deleteRunRefs,
  refSegment,
  removeWorktree,
  stripOwnerPrefix,
  workerRefName,
} from "../src/git/worktree.js";
import {
  git,
  gitCommit,
  initRepo,
  makeTempDir,
  removeTempDir,
  writeFixture,
} from "./helpers.js";

describe("worktree lifecycle", () => {
  let base: string;
  let repo: string;
  let origin: string;

  beforeEach(async () => {
    base = await makeTempDir("loopsync-worktree-");
    origin = join(base, "origin.git");

    repo = join(base, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    // No `git push`: clone the repo into a bare origin, then fetch so origin/main exists.
    await git(base, ["clone", "--bare", "--quiet", repo, origin]);
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["fetch", "--quiet", "origin"]);
  });

  afterEach(async () => {
    await removeTempDir(base);
  });

  it("never overwrites a saved worker ref: two saves for the same task and attempt keep both", async () => {
    const first = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await writeFixture(repo, "a.txt", "a\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "second");
    const second = (await git(repo, ["rev-parse", "HEAD"])).trim();

    const name = workerRefName("run-1", "T1", 1);
    expect(await createRefNoOverwrite(repo, name, first)).toBe(name);
    expect(await createRefNoOverwrite(repo, name, second)).toBe(`${name}-2`);
    // Saving the same commit again reuses its ref instead of adding another.
    expect(await createRefNoOverwrite(repo, name, second)).toBe(`${name}-2`);

    expect((await git(repo, ["rev-parse", name])).trim()).toBe(first);
    expect((await git(repo, ["rev-parse", `${name}-2`])).trim()).toBe(second);
    expect((await deleteRunRefs(repo, "run-1")).sort()).toEqual([name, `${name}-2`]);
  });

  it("creates an isolated worktree with zdiff3 and rerere", async () => {
    const info = await createWorktree(repo, "loopsync/issue-9", "origin/main", "run-1");
    expect(info.path).toBe(join(repo, ".loopsync", "worktrees", "run-1"));
    expect(info.branch).toBe("loopsync/issue-9");
    expect(info.baseSha).toBe((await git(repo, ["rev-parse", "origin/main"])).trim());

    await access(info.path);
    expect((await git(info.path, ["config", "merge.conflictStyle"])).trim()).toBe("zdiff3");
    expect((await git(info.path, ["config", "rerere.enabled"])).trim()).toBe("true");

    // .loopsync/ is ignored through the untracked info/exclude; no tracked file changes.
    const exclude = await readFile(join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n")).toContain(".loopsync/");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");

    await expect(assertInsideWorktree(info.path, info.path)).resolves.toBeUndefined();
    await expect(assertInsideWorktree(repo, info.path)).rejects.toThrow(
      /Refusing to operate outside the run worktree/
    );

    await removeWorktree(repo, info.path);
    await expect(access(info.path)).rejects.toThrow();
  });

  it("reuses an existing branch", async () => {
    await git(repo, ["branch", "feature"]);
    const info = await createWorktree(repo, "feature", "origin/main", "run-2");
    expect(info.branch).toBe("feature");
    await removeWorktree(repo, info.path);
  });

  it("rejects unsafe branch and run identifiers", async () => {
    await expect(createWorktree(repo, "owner:", "origin/main", "run-3")).rejects.toThrow(
      /branch is empty/
    );
    await expect(createWorktree(repo, "loopsync/x", "origin/main", "../escape")).rejects.toThrow(
      /runId must match/
    );
  });
});

describe("branch name helpers", () => {
  it("strips owner prefixes and rejects empty branches", () => {
    expect(stripOwnerPrefix("octocat:feature/x")).toBe("feature/x");
    expect(stripOwnerPrefix("  feature/x  ")).toBe("feature/x");
    expect(() => assertNonEmptyBranch("")).toThrow(/empty/);
    expect(assertNonEmptyBranch("owner:feature")).toBe("feature");
  });

  it("builds worker ref names only from safe task id segments", () => {
    expect(workerRefName("run-1", "T4", 2)).toBe("refs/loopsync/run-1/T4/a2");
    expect(refSegment("T4")).toBe("T4");
    expect(refSegment("a/b c:d~e^f?g*h[i\\j")).toBe("a-b-c-d-e-f-g-h-i-j");
    expect(refSegment("../evil..x.lock")).toBe("evil.x");
    expect(refSegment(".hidden.")).toBe("hidden");
    expect(workerRefName("run-1", "../../heads/main", 1)).toBe("refs/loopsync/run-1/heads-main/a1");
    expect(() => refSegment("")).toThrow(/Cannot build a git ref/);
    expect(() => refSegment("..")).toThrow(/Cannot build a git ref/);
    expect(() => refSegment("...lock.")).not.toThrow();
    expect(() => refSegment("-.")).toThrow(/Cannot build a git ref/);
    expect(() => workerRefName("run-1", "/", 1)).toThrow(/task id/);
    expect(() => workerRefName("run-1", "T1", 0)).toThrow(/attempt/);
  });
});
