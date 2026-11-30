import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDrift } from "../src/git/drift.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("checkDrift", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-drift-");
    await initRepo(dir);
    await writeFixture(dir, "a.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("reports a clean merge for non-conflicting branches", async () => {
    await git(dir, ["checkout", "-b", "feature"]);
    await writeFixture(dir, "b.txt", "feature\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "feature change");

    await git(dir, ["checkout", "main"]);
    await writeFixture(dir, "c.txt", "main\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "main change");
    await git(dir, ["checkout", "feature"]);

    const report = await checkDrift(dir, "main");
    expect(report.status).toBe("clean");
    expect(report.conflictedFiles).toEqual([]);
    expect(report.treeOid).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("reports conflicted files for conflicting branches", async () => {
    await git(dir, ["checkout", "-b", "feature"]);
    await writeFixture(dir, "a.txt", "feature\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "feature change");

    await git(dir, ["checkout", "main"]);
    await writeFixture(dir, "a.txt", "main\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "main change");
    await git(dir, ["checkout", "feature"]);

    const report = await checkDrift(dir, "main");
    expect(report.status).toBe("conflicted");
    expect(report.conflictedFiles).toContain("a.txt");
    expect(report.treeOid).toBeDefined();
  });
});
