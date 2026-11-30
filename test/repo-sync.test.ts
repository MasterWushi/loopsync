import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOOPSYNC_MANAGED_BLOCK,
  LOOPSYNC_BLOCK_END,
  LOOPSYNC_BLOCK_START,
} from "../src/actions/init.js";
import { syncRepoFiles } from "../src/actions/repo-sync.js";
import { bundledSkillsRoot, installBundledSkills } from "../src/harnesses/skills.js";
import { VERSION } from "../src/version.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const OLD_BLOCK = [
  LOOPSYNC_BLOCK_START,
  "## loopsync",
  "",
  "old instructions",
  LOOPSYNC_BLOCK_END,
].join("\n");

async function seedRepo(directory: string, outdated: boolean): Promise<void> {
  await initRepo(directory);
  await git(directory, ["config", "user.name", "t"]);
  await git(directory, ["config", "user.email", "t@t"]);
  await writeFixture(directory, "README.md", "base\n");
  await installBundledSkills(directory);
  if (outdated) {
    await writeFixture(directory, ".agents/skills/loopsync-spec/SKILL.md", "old skill\n");
    await writeFixture(
      directory,
      "AGENTS.md",
      `# AGENTS\n\n${OLD_BLOCK}\n\nKeep this text.\n`
    );
  } else {
    await writeFixture(
      directory,
      "AGENTS.md",
      `# AGENTS\n\n${LOOPSYNC_MANAGED_BLOCK}\n\nKeep this text.\n`
    );
  }
  await git(directory, ["add", "-A"]);
  await gitCommit(directory, "seed");
}

async function head(directory: string): Promise<string> {
  return (await git(directory, ["rev-parse", "HEAD"])).trim();
}

describe("syncRepoFiles", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-repo-sync-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("updates outdated skills and managed blocks, then commits only those files", async () => {
    const repo = join(dir, "repo");
    await seedRepo(repo, true);
    const before = await head(repo);

    const result = await syncRepoFiles(repo, "main");

    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(result.commitSha).not.toBe(before);
    expect(result.warnings).toContain(
      `Updated loopsync files in this repo to v${VERSION} (commit ${result.commitSha?.slice(0, 7)}).`
    );

    expect(await readFile(join(repo, ".agents/skills/loopsync-spec/SKILL.md"), "utf8")).toBe(
      await readFile(join(bundledSkillsRoot(), "loopsync-spec", "SKILL.md"), "utf8")
    );
    const agents = await readFile(join(repo, "AGENTS.md"), "utf8");
    expect(agents).toContain(LOOPSYNC_MANAGED_BLOCK);
    expect(agents).toContain("Keep this text.");
    expect(agents).not.toContain("old instructions");
    expect(agents).toMatch(/# AGENTS\n\n<!-- loopsync:start -->/);

    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
    expect((await git(repo, ["log", "-1", "--pretty=%s"])).trim()).toBe(
      `chore: update loopsync files to v${VERSION}`
    );
    const committed = (await git(repo, ["show", "--name-only", "--pretty=format:", "HEAD"]))
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(committed).toEqual([".agents/skills/loopsync-spec/SKILL.md", "AGENTS.md"]);
  });

  it("warns and changes nothing when the checkout is dirty", async () => {
    const repo = join(dir, "repo");
    await seedRepo(repo, true);
    const before = await head(repo);
    await writeFixture(repo, "dirty.txt", "uncommitted\n");

    const result = await syncRepoFiles(repo, "main");

    expect(result.commitSha).toBeNull();
    expect(result.warnings).toEqual([
      `loopsync files in this repo are older than the installed loopsync v${VERSION}; ` +
        "they update on the next start from a clean main checkout, or run init.",
    ]);
    expect(await head(repo)).toBe(before);
    expect(await readFile(join(repo, ".agents/skills/loopsync-spec/SKILL.md"), "utf8")).toBe(
      "old skill\n"
    );
  });

  it("warns and changes nothing when the checkout is not on the base branch", async () => {
    const repo = join(dir, "repo");
    await seedRepo(repo, true);
    await git(repo, ["checkout", "-b", "feature"]);
    const before = await head(repo);

    const result = await syncRepoFiles(repo, "main");

    expect(result.commitSha).toBeNull();
    expect(result.warnings.join("\n")).toContain("clean main checkout");
    expect(await head(repo)).toBe(before);
  });

  it("does nothing when the repo is current", async () => {
    const repo = join(dir, "repo");
    await seedRepo(repo, false);
    const before = await head(repo);

    const result = await syncRepoFiles(repo, "main");

    expect(result).toEqual({ warnings: [], updated: [], commitSha: null });
    expect(await head(repo)).toBe(before);
  });

  it("does not add a managed block where none exists", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "t"]);
    await git(repo, ["config", "user.email", "t@t"]);
    await writeFixture(repo, "AGENTS.md", "# AGENTS\n\nNo loopsync block here.\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "seed");

    const result = await syncRepoFiles(repo, "main");

    expect(result).toEqual({ warnings: [], updated: [], commitSha: null });
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toBe(
      "# AGENTS\n\nNo loopsync block here.\n"
    );
  });

  it("does not install skills in a repo that never ran init", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await git(repo, ["config", "user.name", "t"]);
    await git(repo, ["config", "user.email", "t@t"]);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "seed");
    const before = await head(repo);

    const result = await syncRepoFiles(repo, "main");

    expect(result.commitSha).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(await head(repo)).toBe(before);
  });
});
