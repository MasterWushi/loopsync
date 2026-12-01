import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAction } from "../src/actions/start.js";
import { detectWorktreeLayout } from "../src/git/worktree.js";
import { isInPlaceRun, readRunState, runLayout } from "../src/state/store.js";
import { git, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";
import { makeLinkedWorktreeRepo, type LinkedWorktreeRepo } from "./helpers/linked-worktree.js";

async function worktreeCount(repo: string): Promise<number> {
  const out = await git(repo, ["worktree", "list", "--porcelain"]);
  return out.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("worktree layouts", () => {
  let dir: string;
  let fx: LinkedWorktreeRepo;

  beforeEach(async () => {
    dir = await makeTempDir();
    fx = await makeLinkedWorktreeRepo(dir);
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("detectWorktreeLayout tells a linked worktree from the main checkout", async () => {
    const linked = await detectWorktreeLayout(fx.linked);
    expect(linked.linked).toBe(true);
    expect(linked.commonDir).toBe(join(fx.repo, ".git"));
    expect(linked.gitDir).not.toBe(linked.commonDir);

    const main = await detectWorktreeLayout(fx.repo);
    expect(main.linked).toBe(false);
    expect(main.gitDir).toBe(main.commonDir);

    // A subdirectory of the linked worktree is still linked.
    await writeFixture(fx.linked, "sub/file.txt", "x\n");
    expect((await detectWorktreeLayout(join(fx.linked, "sub"))).linked).toBe(true);
  });

  it("auto picks in-place in a clean linked worktree on a feature branch", async () => {
    const head = (await git(fx.linked, ["rev-parse", "HEAD"])).trim();
    const before = await worktreeCount(fx.repo);

    const result = await startAction.handler(
      { prompt: "In place work", title: "In place work" },
      { repoRoot: fx.repo, cwd: fx.linked }
    );

    expect(result.layout).toBe("in-place");
    expect(result.worktreePath).toBe(fx.linked);
    expect(result.branch).toBe(fx.branch);
    expect(result.baseSha).toBe(head);
    expect(await worktreeCount(fx.repo)).toBe(before);
    expect(await exists(join(fx.repo, ".loopsync", "worktrees", result.runId))).toBe(false);
    // The linked worktree stays on its branch and stays clean.
    expect((await git(fx.linked, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(fx.branch);
    expect((await git(fx.linked, ["status", "--porcelain"])).trim()).toBe("");

    const state = await readRunState(fx.repo, result.runId);
    expect(state.layout).toBe("in-place");
    expect(isInPlaceRun(state)).toBe(true);
    expect(state.worktreePath).toBe(fx.linked);
    expect(state.branch).toBe(fx.branch);
    expect(state.baseSha).toBe(head);
    expect(await readFile(result.specPath, "utf8")).toContain(`base_sha: ${head}`);
  });

  it("explicit in-place works when the repo root itself is the linked worktree", async () => {
    const result = await startAction.handler(
      { prompt: "Root linked", title: "Root linked", layout: "in-place" },
      { repoRoot: fx.linked }
    );
    expect(result.layout).toBe("in-place");
    expect(result.worktreePath).toBe(fx.linked);
    expect(result.branch).toBe(fx.branch);
    expect((await git(fx.linked, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("explicit sibling in a linked worktree creates a run worktree", async () => {
    const result = await startAction.handler(
      { prompt: "Sibling", title: "Sibling", layout: "sibling" },
      { repoRoot: fx.repo, cwd: fx.linked }
    );
    expect(result.layout).toBe("sibling");
    expect(result.branch).toBe("loopsync/task-sibling");
    expect(result.worktreePath).toBe(join(fx.repo, ".loopsync", "worktrees", result.runId));
  });

  const fallbacks: Array<{
    name: string;
    setup: (fx: LinkedWorktreeRepo) => Promise<{ cwd: string; base?: string }>;
    error: RegExp;
  }> = [
    {
      name: "a dirty working tree",
      setup: async (f) => {
        await writeFixture(f.linked, "scratch.txt", "dirty\n");
        return { cwd: f.linked };
      },
      error: /not clean/,
    },
    {
      name: "a detached HEAD",
      setup: async (f) => {
        await git(f.linked, ["checkout", "--detach"]);
        return { cwd: f.linked };
      },
      error: /detached/,
    },
    {
      name: "the base branch",
      setup: async (f) => ({ cwd: f.linked, base: f.branch }),
      error: /on the base branch/,
    },
    {
      name: "the main checkout",
      setup: async (f) => ({ cwd: f.repo }),
      error: /main checkout, not a linked worktree/,
    },
  ];

  for (const fallback of fallbacks) {
    it(`auto records sibling and explicit in-place fails on ${fallback.name}`, async () => {
      const { cwd, base } = await fallback.setup(fx);
      const before = await worktreeCount(fx.repo);

      await expect(
        startAction.handler(
          { prompt: "Forced", title: "Forced", layout: "in-place", ...(base ? { base } : {}) },
          { repoRoot: fx.repo, cwd }
        )
      ).rejects.toThrow(fallback.error);
      expect(await worktreeCount(fx.repo)).toBe(before);

      const result = await startAction.handler(
        { prompt: "Auto", title: "Auto", ...(base ? { base } : {}) },
        { repoRoot: fx.repo, cwd }
      );
      expect(result.layout).toBe("sibling");
      expect(result.branch).toBe(`loopsync/${result.runId}`);
      expect(result.worktreePath).toBe(join(fx.repo, ".loopsync", "worktrees", result.runId));
      const state = await readRunState(fx.repo, result.runId);
      expect(state.layout).toBe("sibling");
      expect(isInPlaceRun(state)).toBe(false);
    });
  }

  it("treats run state without a layout as sibling", () => {
    expect(runLayout({})).toBe("sibling");
    expect(isInPlaceRun({})).toBe(false);
    expect(isInPlaceRun({ layout: "in-place" })).toBe(true);
  });
});
