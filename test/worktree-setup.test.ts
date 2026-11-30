import { access, lstat, mkdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProject, loopsyncConfigSchema } from "../src/adapters/detector.js";
import { setupWorktree } from "../src/git/worktree-setup.js";
import { createWorktree } from "../src/git/worktree.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

function packageJson(): string {
  return JSON.stringify({ name: "fixture", version: "1.0.0", scripts: {} });
}

describe("worktree dependency setup", () => {
  let base: string;
  let repo: string;
  let counter: number;

  beforeEach(async () => {
    base = await makeTempDir("loopsync-setup-");
    repo = join(base, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    counter = 0;
  });

  afterEach(async () => {
    await removeTempDir(base);
  });

  async function newWorktree(): Promise<string> {
    counter += 1;
    const info = await createWorktree(repo, `loopsync/wt-${counter}`, "main", `wt-${counter}`);
    return info.path;
  }

  async function commitPackageJson(): Promise<void> {
    await writeFixture(repo, "package.json", packageJson());
    await git(repo, ["add", "package.json"]);
    await gitCommit(repo, "package manifest");
  }

  it("links node_modules and records an anchored info/exclude entry", async () => {
    await commitPackageJson();
    await writeFixture(repo, "node_modules/left-pad/index.js", "module.exports = 1;\n");

    const worktree = await newWorktree();
    const excludePath = join(repo, ".git", "info", "exclude");
    const before = await readFile(excludePath, "utf8");
    await writeFixture(repo, ".git/info/exclude", `${before}/node_modules\n`);

    const project = await detectProject(repo);
    expect(project.ecosystem).toBe("node");
    const result = await setupWorktree(repo, worktree, loopsyncConfigSchema.parse({}), project);

    expect(result.linkedPaths).toEqual(["node_modules"]);
    expect((await lstat(join(worktree, "node_modules"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(worktree, "node_modules"))).toBe(join(repo, "node_modules"));
    expect(
      await readFile(join(worktree, "node_modules/left-pad/index.js"), "utf8")
    ).toContain("module.exports");

    const exclude = await readFile(excludePath, "utf8");
    expect(exclude.split("\n")).toContain("/node_modules");
    expect(exclude).not.toContain("node_modules/");
    expect(exclude.split("\n").filter((line) => line === "/node_modules")).toHaveLength(1);
    expect((await git(worktree, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("links .venv only when the main checkout has one", async () => {
    await writeFixture(repo, "pyproject.toml", '[project]\nname = "fixture"\nversion = "1.0.0"\n');
    await git(repo, ["add", "pyproject.toml"]);
    await gitCommit(repo, "python manifest");

    const project = await detectProject(repo);
    expect(project.ecosystem).toBe("python");

    const missing = await newWorktree();
    await setupWorktree(repo, missing, loopsyncConfigSchema.parse({}), project);
    await expect(lstat(join(missing, ".venv"))).rejects.toThrow();
    expect(await readFile(join(repo, ".git", "info", "exclude"), "utf8")).not.toContain("/.venv");

    await mkdir(join(repo, ".venv", "bin"), { recursive: true });
    const present = await newWorktree();
    const result = await setupWorktree(repo, present, loopsyncConfigSchema.parse({}), project);

    expect(result.linkedPaths).toEqual([".venv"]);
    expect((await lstat(join(present, ".venv"))).isSymbolicLink()).toBe(true);
    expect((await git(present, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("uses configured linkPaths instead of the ecosystem defaults", async () => {
    await commitPackageJson();
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await mkdir(join(repo, "vendor-deps"), { recursive: true });
    const worktree = await newWorktree();
    const config = loopsyncConfigSchema.parse({
      worktree: { setup: { linkPaths: ["vendor-deps"] } },
    });

    const result = await setupWorktree(repo, worktree, config, await detectProject(repo));

    expect(result.linkedPaths).toEqual(["vendor-deps"]);
    await expect(lstat(join(worktree, "node_modules"))).rejects.toThrow();
    expect((await lstat(join(worktree, "vendor-deps"))).isSymbolicLink()).toBe(true);
    const exclude = await readFile(join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n")).toContain("/vendor-deps");
    expect(exclude).not.toContain("/node_modules");
  });

  it("skips link paths that do not exist in the main checkout", async () => {
    await commitPackageJson();
    const worktree = await newWorktree();

    const result = await setupWorktree(
      repo,
      worktree,
      loopsyncConfigSchema.parse({}),
      await detectProject(repo)
    );

    expect(result.linkedPaths).toEqual([]);
    await expect(lstat(join(worktree, "node_modules"))).rejects.toThrow();
    expect(await readFile(join(repo, ".git", "info", "exclude"), "utf8")).not.toContain(
      "/node_modules"
    );
  });

  it("runs setup commands in the worktree", async () => {
    await commitPackageJson();
    const worktree = await newWorktree();
    const config = loopsyncConfigSchema.parse({
      worktree: {
        setup: {
          commands: [
            { id: "mark", cmd: "printf setup-ran > setup-marker.txt", timeoutSec: 10 },
          ],
        },
      },
    });

    const result = await setupWorktree(repo, worktree, config, await detectProject(repo));

    expect(result.commands.map((command) => [command.id, command.passed])).toEqual([["mark", true]]);
    expect(await readFile(join(worktree, "setup-marker.txt"), "utf8")).toBe("setup-ran");
    await expect(access(join(repo, "setup-marker.txt"))).rejects.toThrow();
  });

  it("fails with the command id, exit code, and log path when a setup command fails", async () => {
    await commitPackageJson();
    const worktree = await newWorktree();
    const config = loopsyncConfigSchema.parse({
      worktree: {
        setup: {
          commands: [{ id: "bootstrap", cmd: "exit 7", timeoutSec: 10 }],
        },
      },
    });

    const error = await setupWorktree(repo, worktree, config, await detectProject(repo)).then(
      () => null,
      (caught: Error) => caught
    );

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain(
      'Worktree setup command "bootstrap" failed with exit code 7'
    );
    const match = error?.message.match(/full log saved to (.+\.log)/);
    expect(match).not.toBeNull();
    await expect(access(match![1])).resolves.toBeUndefined();
  });
});
