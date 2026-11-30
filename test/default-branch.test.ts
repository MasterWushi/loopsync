import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectDefaultBranch, resolveDefaultBranch } from "../src/git/default-branch.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("detectDefaultBranch", () => {
  let dir: string;
  let remote: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-branch-");
    remote = await makeTempDir("loopsync-branch-origin-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
    await removeTempDir(remote);
  });

  async function seed(branch: string): Promise<void> {
    await initRepo(dir);
    await git(dir, ["checkout", "-q", "-b", branch]);
    await writeFixture(dir, "a.txt", "a\n");
    await git(dir, ["add", "a.txt"]);
    await gitCommit(dir, "base");
  }

  async function addOrigin(branches: string[]): Promise<void> {
    await git(remote, ["init", "-q", "--bare"]);
    await git(dir, ["remote", "add", "origin", remote]);
    for (const branch of branches) {
      await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    }
    await git(dir, ["fetch", "-q", "origin"]);
  }

  it("prefers origin/HEAD over everything else", async () => {
    await seed("trunk");
    await addOrigin(["trunk", "main"]);
    await git(dir, ["remote", "set-head", "origin", "trunk"]);
    expect(await detectDefaultBranch(dir)).toBe("trunk");
  });

  it("uses origin/main, then origin/master, before local branches", async () => {
    await seed("master");
    await addOrigin(["master"]);
    await git(dir, ["checkout", "-q", "-b", "main"]); // local main only
    await git(dir, ["checkout", "-q", "-b", "feature/x"]);
    expect(await detectDefaultBranch(dir)).toBe("master");
  });

  it("uses local main, then local master, before the current branch", async () => {
    await seed("master");
    await git(dir, ["checkout", "-q", "-b", "feature/x"]);
    expect(await detectDefaultBranch(dir)).toBe("master");
    await git(dir, ["branch", "main"]);
    expect(await detectDefaultBranch(dir)).toBe("main");
  });

  it("falls back to the current branch, then to main", async () => {
    await seed("trunk");
    expect(await detectDefaultBranch(dir)).toBe("trunk");
    expect(await detectDefaultBranch(remote)).toBe("main"); // empty dir, not a repo
  });

  it("lets an explicit configured branch win", async () => {
    await seed("main");
    expect(await resolveDefaultBranch(dir, "develop")).toBe("develop");
    expect(await resolveDefaultBranch(dir, null)).toBe("main");
  });
});
