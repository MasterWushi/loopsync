import { access, lstat, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INIT_COMMIT_MESSAGE,
  LOOPSYNC_BLOCK_START,
  LOOPSYNC_MANAGED_BLOCK,
  initAction,
} from "../src/actions/init.js";
import { loopsyncConfigSchema } from "../src/adapters/detector.js";
import { BUNDLED_SKILL_NAMES } from "../src/harnesses/skills.js";
import {
  git,
  gitCommit,
  initRepo,
  makeTempDir,
  removeTempDir,
  writeFixture,
} from "./helpers.js";

const PACKAGE_JSON = JSON.stringify({
  name: "fixture",
  scripts: { typecheck: "tsc --noEmit", test: "vitest run" },
});

const WORKFLOW = [
  "name: ci",
  "on: push",
  "jobs:",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - run: npm ci",
  "      - run: touch ci-executed.txt",
  "      - run: npm ci",
  "      - run: |",
  "          echo one",
  "          echo two",
  "",
].join("\n");

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("init action", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-init-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("scaffolds AGENTS.md, CLAUDE.md and a valid loopsync.json", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, ".github/workflows/ci.yml", WORKFLOW);

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.ecosystem).toBe("node");
    expect(result.tier1.map((check) => check.id)).toEqual(["typecheck", "test"]);
    expect(result.ciHints).toEqual([
      "npm ci",
      "touch ci-executed.txt",
      "echo one",
      "echo two",
    ]);
    expect(result.files.slice(0, 4)).toEqual([
      { path: "AGENTS.md", status: "created" },
      { path: "CLAUDE.md", status: "created" },
      { path: "loopsync.json", status: "created" },
      { path: ".mcp.json", status: "created" },
    ]);
    expect(result.warnings).toEqual([]);

    const mcp = JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcp.mcpServers.loopsync).toEqual({ command: "loopsync-mcp", args: [] });

    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("Detected ecosystem: `node`");
    expect(agents).toContain("`npm run test`");
    expect(agents).toContain("`INVARIANTS.md`");
    expect(agents).toContain("npm ci");
    expect(agents).toContain(LOOPSYNC_MANAGED_BLOCK);
    expect(agents.split("\n").length).toBeLessThanOrEqual(110);

    const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
    expect(claude).toContain("Read `AGENTS.md` first");
    expect(claude).toContain("`INVARIANTS.md`");
    expect(claude).toContain(LOOPSYNC_MANAGED_BLOCK);
    expect(claude.trimEnd().split("\n").length).toBeLessThanOrEqual(12);

    const config = loopsyncConfigSchema.parse(
      JSON.parse(await readFile(join(dir, "loopsync.json"), "utf8"))
    );
    expect(config.version).toBe(1);
    expect(config.project.defaultBranch).toBe("main");
    expect(config.verification.tier1.map((check) => check.id)).toEqual([
      "typecheck",
      "test",
    ]);

    // CI hints are read statically and never executed.
    expect(await fileExists(join(dir, "ci-executed.txt"))).toBe(false);
  });

  it("merges loopsync into an existing .mcp.json and preserves other servers", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(
      dir,
      ".mcp.json",
      JSON.stringify({
        mcpServers: { other: { command: "other-server", args: ["--x"] } },
        custom: true,
      })
    );

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files.find((file) => file.path === ".mcp.json")?.status).toBe(
      "overwritten"
    );
    const mcp = JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
      custom: boolean;
    };
    expect(mcp.mcpServers.other).toEqual({ command: "other-server", args: ["--x"] });
    expect(mcp.mcpServers.loopsync).toEqual({ command: "loopsync-mcp", args: [] });
    expect(mcp.custom).toBe(true);
  });

  it("leaves an existing loopsync MCP entry unchanged unless forced", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    const custom = {
      mcpServers: { loopsync: { command: "custom-mcp", args: ["--stdio"] } },
    };
    await writeFixture(dir, ".mcp.json", JSON.stringify(custom));

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files.find((file) => file.path === ".mcp.json")?.status).toBe("skipped");
    expect(JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8"))).toEqual(custom);

    const forced = await initAction.handler({ force: true }, { repoRoot: dir });

    expect(forced.files.find((file) => file.path === ".mcp.json")?.status).toBe(
      "overwritten"
    );
    const mcp = JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcp.mcpServers.loopsync).toEqual({ command: "loopsync-mcp", args: [] });
  });

  it("warns and leaves invalid .mcp.json untouched", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, ".mcp.json", "{ not json");

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files.find((file) => file.path === ".mcp.json")?.status).toBe("skipped");
    expect(
      result.warnings.some((warning) =>
        warning.includes(".mcp.json is not valid JSON")
      )
    ).toBe(true);
    expect(await readFile(join(dir, ".mcp.json"), "utf8")).toBe("{ not json");
  });

  it("skips existing files without force", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "loopsync.json", '{"keep": true}\n');

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "created" });
    expect(result.files[1]).toEqual({ path: "CLAUDE.md", status: "created" });
    expect(result.files[2]).toEqual({ path: "loopsync.json", status: "skipped" });
    expect(await readFile(join(dir, "loopsync.json"), "utf8")).toBe('{"keep": true}\n');
  });

  it("adds the managed block to existing AGENTS.md and CLAUDE.md and stays idempotent", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "AGENTS.md", "# Agents\n\nKeep this line.\n");
    await writeFixture(dir, "CLAUDE.md", "# Claude\n\nKeep that line.\n");

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files.slice(0, 2)).toEqual([
      { path: "AGENTS.md", status: "overwritten" },
      { path: "CLAUDE.md", status: "overwritten" },
    ]);
    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toBe(`# Agents\n\nKeep this line.\n\n${LOOPSYNC_MANAGED_BLOCK}\n`);
    const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
    expect(claude).toBe(`# Claude\n\nKeep that line.\n\n${LOOPSYNC_MANAGED_BLOCK}\n`);

    const again = await initAction.handler({}, { repoRoot: dir });

    expect(again.files.slice(0, 2)).toEqual([
      { path: "AGENTS.md", status: "skipped" },
      { path: "CLAUDE.md", status: "skipped" },
    ]);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe(agents);
    expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toBe(claude);
  });

  it("replaces a changed managed block in place and keeps surrounding text", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(
      dir,
      "AGENTS.md",
      `# Agents\n\n${LOOPSYNC_BLOCK_START}\nOLD RULE\n<!-- loopsync:end -->\n\nTail text.\n`
    );

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "overwritten" });
    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toBe(`# Agents\n\n${LOOPSYNC_MANAGED_BLOCK}\n\nTail text.\n`);
    expect(agents).not.toContain("OLD RULE");
    expect(agents.split(LOOPSYNC_BLOCK_START)).toHaveLength(2);
  });

  it("warns and leaves a file with only one marker unchanged", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    const partial = `# Agents\n\n${LOOPSYNC_BLOCK_START}\n`;
    await writeFixture(dir, "AGENTS.md", partial);

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "skipped" });
    expect(
      result.warnings.some(
        (warning) => warning.includes("AGENTS.md") && warning.includes("one loopsync marker")
      )
    ).toBe(true);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe(partial);
  });

  it("reports managed-block changes on a dry run without writing", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "AGENTS.md", "# Agents\n");
    await writeFixture(dir, "CLAUDE.md", "# Claude\n");

    const result = await initAction.handler({ dryRun: true }, { repoRoot: dir });

    expect(result.files.slice(0, 2)).toEqual([
      { path: "AGENTS.md", status: "overwritten" },
      { path: "CLAUDE.md", status: "overwritten" },
    ]);
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("# Agents\n");
    expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toBe("# Claude\n");
  });

  it("overwrites existing files with force", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "AGENTS.md", "# keep me\n");

    const result = await initAction.handler({ force: true }, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "overwritten" });
    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("# AGENTS.md");
    expect(agents).toContain(LOOPSYNC_MANAGED_BLOCK);
    expect(agents).not.toContain("keep me");
  });

  it("writes nothing on a dry run", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);

    const result = await initAction.handler({ dryRun: true }, { repoRoot: dir });

    expect(result.files.slice(0, 4).map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
      "created",
    ]);
    expect(result.files.every((file) => file.status === "created")).toBe(true);
    expect(result.warnings).toContain("Dry run: no files were written.");
    for (const name of ["AGENTS.md", "CLAUDE.md", "loopsync.json", ".mcp.json"]) {
      expect(await fileExists(join(dir, name))).toBe(false);
    }
    expect(await fileExists(join(dir, ".agents"))).toBe(false);
    expect(await fileExists(join(dir, ".claude"))).toBe(false);
  });

  it("installs bundled skills and lists them in files", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);

    const result = await initAction.handler({}, { repoRoot: dir });

    const paths = result.files.map((file) => file.path);
    for (const name of BUNDLED_SKILL_NAMES) {
      expect(paths).toContain(`.agents/skills/${name}/SKILL.md`);
      expect(paths).toContain(`.claude/skills/${name}`);
      expect(
        await readFile(join(dir, ".agents", "skills", name, "SKILL.md"), "utf8")
      ).not.toBe("");
      expect(await fileExists(join(dir, ".claude", "skills", name))).toBe(true);
    }
  });

  it("warns about unparseable workflows and keeps the other hints", async () => {
    await writeFixture(dir, ".github/workflows/bad.yml", "jobs: [unterminated\n");
    await writeFixture(
      dir,
      ".github/workflows/good.yaml",
      ["jobs:", "  build:", "    steps:", "      - run: make build", ""].join("\n")
    );

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.ciHints).toEqual(["make build"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(
      /Could not parse \.github\/workflows\/bad\.yml:/
    );
    expect(await fileExists(join(dir, "AGENTS.md"))).toBe(true);
  });

  describe("commit and verify", () => {
    const PASSING_PACKAGE_JSON = JSON.stringify({ name: "fixture", scripts: { test: "true" } });

    async function seedRepo(): Promise<void> {
      await initRepo(dir);
      await git(dir, ["config", "user.name", "t"]);
      await git(dir, ["config", "user.email", "t@t"]);
      await writeFixture(dir, "package.json", PASSING_PACKAGE_JSON);
      await writeFixture(dir, "CLAUDE.md", "# user claude\n");
      await writeFixture(dir, "src/app.js", "export const a = 1;\n");
      await git(dir, ["add", "-A"]);
      await gitCommit(dir, "base");
    }

    /** The guard diffs origin/main..HEAD, so the unpushed init commit is in scope. */
    let remote: string | null = null;
    afterEach(async () => {
      if (remote) {
        await removeTempDir(remote);
        remote = null;
      }
    });

    async function addOrigin({ setHead = true } = {}): Promise<void> {
      remote = await makeTempDir("loopsync-init-origin-");
      await git(remote, ["init", "-q", "--bare"]);
      await git(dir, ["remote", "add", "origin", remote]);
      await git(dir, ["push", "-q", "origin", "main"]);
      if (setHead) {
        await git(dir, ["remote", "set-head", "origin", "main"]);
      }
    }

    async function committedPaths(): Promise<string[]> {
      return (await git(dir, ["show", "--name-only", "--format=", "HEAD"]))
        .split("\n")
        .filter(Boolean)
        .sort();
    }

    it("commits only the files init wrote and leaves user changes alone", async () => {
      await seedRepo();
      await writeFixture(dir, "src/app.js", "export const a = 2;\n"); // dirty, unstaged
      await writeFixture(dir, "staged.txt", "staged\n");
      await git(dir, ["add", "staged.txt"]); // pre-staged, unrelated
      await writeFixture(dir, "notes.txt", "untracked\n");

      const result = await initAction.handler({ commit: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      expect(result.commit?.sha).toBe((await git(dir, ["rev-parse", "HEAD"])).trim());
      expect(await git(dir, ["log", "-1", "--format=%s"])).toBe(`${INIT_COMMIT_MESSAGE}\n`);
      expect(result.files.find((f) => f.path === "CLAUDE.md")?.status).toBe("overwritten");

      const paths = await committedPaths();
      expect(paths).toContain("AGENTS.md");
      expect(paths).toContain("CLAUDE.md");
      expect(paths).toContain("loopsync.json");
      expect(paths).toContain(".mcp.json");
      for (const name of BUNDLED_SKILL_NAMES) {
        expect(paths).toContain(`.agents/skills/${name}/SKILL.md`);
        expect(paths.some((p) => p.startsWith(`.claude/skills/${name}`))).toBe(true);
      }
      for (const forbidden of ["src/app.js", "staged.txt", "notes.txt"]) {
        expect(paths).not.toContain(forbidden);
      }

      const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
      expect(claude).toBe(`# user claude\n\n${LOOPSYNC_MANAGED_BLOCK}\n`);
      const status = await git(dir, ["status", "--porcelain"]);
      expect(status).toContain(" M src/app.js");
      expect(status).toContain("A  staged.txt");
      expect(status).toContain("?? notes.txt");
      expect(result.markdown).toContain(`Commit: ${result.commit?.sha}`);
    });

    it("is a clean no-op when re-run on an initialized repo", async () => {
      await seedRepo();
      await initAction.handler({ commit: true }, { repoRoot: dir });
      const head = (await git(dir, ["rev-parse", "HEAD"])).trim();

      const again = await initAction.handler({ commit: true }, { repoRoot: dir });
      expect(again.files.every((f) => f.status === "skipped")).toBe(true);
      expect(again.commit).toEqual({ committed: false, sha: null, paths: [] });
      expect((await git(dir, ["rev-parse", "HEAD"])).trim()).toBe(head);
      expect(await git(dir, ["status", "--porcelain"])).toBe("");
    });

    it("keeps an AGENTS.md symlink and commits its target once", async () => {
      await seedRepo();
      await symlink("CLAUDE.md", join(dir, "AGENTS.md"));
      await git(dir, ["add", "AGENTS.md"]);
      await gitCommit(dir, "link agents to claude");

      const result = await initAction.handler({ commit: true }, { repoRoot: dir });

      expect((await lstat(join(dir, "AGENTS.md"))).isSymbolicLink()).toBe(true);
      const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
      expect(claude).toBe(`# user claude\n\n${LOOPSYNC_MANAGED_BLOCK}\n`);
      expect(claude.split(LOOPSYNC_BLOCK_START)).toHaveLength(2);
      expect(result.files.filter((file) => file.path === "AGENTS.md")).toEqual([]);
      expect(result.files.filter((file) => file.path === "CLAUDE.md")).toEqual([
        { path: "CLAUDE.md", status: "overwritten" },
      ]);
      expect(result.commit?.paths).toContain("CLAUDE.md");
      expect(result.commit?.paths).not.toContain("AGENTS.md");
    });

    it("--ready runs init, scoped commit, probe and verify", async () => {
      await seedRepo();

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      // loopsync.json now exists, so probe reads checks from it.
      expect(result.probe?.ecosystem).toBe("custom");
      expect(result.probe?.config.present).toBe(true);
      expect(result.probe?.checks.map((c) => c.id)).toEqual(["test"]);
      // Verify ran against the init commit.
      expect(result.verify?.sha).toBe(result.commit?.sha);
      expect(result.verify?.passed).toBe(true);
      expect(result.verify?.tier1.map((c) => c.id)).toEqual(["test"]);
      expect(result.passed).toBe(true);
      expect(result.markdown).toContain("Probe: ecosystem custom; checks: test");
      expect(result.markdown).toContain("Verify: PASS");
    });

    it("--ready commits generated files under an ignored .claude/ directory", async () => {
      await seedRepo();
      await writeFixture(dir, ".gitignore", ".claude/\n.loopsync/\n");
      await git(dir, ["add", ".gitignore"]);
      await gitCommit(dir, "ignore .claude");

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      const paths = await committedPaths();
      for (const name of BUNDLED_SKILL_NAMES) {
        expect(paths.some((p) => p.startsWith(`.claude/skills/${name}`))).toBe(true);
      }
      expect(result.warnings.some((w) => w.startsWith(".claude/skills/"))).toBe(true);
      expect(result.markdown).toContain("git add -f");
      expect(result.passed).toBe(true);
      expect(await git(dir, ["status", "--porcelain"])).toBe("");
    });

    it("never commits an ignored, untracked CLAUDE.md, but still adds the block locally", async () => {
      await seedRepo();
      await writeFixture(dir, ".gitignore", "CLAUDE.md\n");
      await git(dir, ["rm", "-q", "--cached", "CLAUDE.md"]);
      await git(dir, ["add", ".gitignore"]);
      await gitCommit(dir, "untrack CLAUDE.md");

      const result = await initAction.handler({ commit: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      expect(await committedPaths()).not.toContain("CLAUDE.md");
      expect(await git(dir, ["ls-files", "CLAUDE.md"])).toBe("");
      expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toContain("<!-- loopsync:start -->");
      expect(result.warnings).toContain(
        "CLAUDE.md is ignored by .gitignore; init updated it locally but did not commit it."
      );
    });

    it("writes an ignored .mcp.json locally but does not commit it", async () => {
      await seedRepo();
      await writeFixture(dir, ".gitignore", ".mcp.json\n");
      await git(dir, ["add", ".gitignore"]);
      await gitCommit(dir, "ignore .mcp.json");

      const result = await initAction.handler({ commit: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      expect(await committedPaths()).not.toContain(".mcp.json");
      expect(result.commit?.paths).not.toContain(".mcp.json");
      const mcp = JSON.parse(await readFile(join(dir, ".mcp.json"), "utf8"));
      expect(mcp.mcpServers.loopsync.command).toBe("loopsync-mcp");
      expect(result.warnings).toContain(
        ".mcp.json is ignored by .gitignore; init updated it locally but did not commit it."
      );
      expect(await git(dir, ["status", "--porcelain"])).toBe("");
    });

    it("--ready passes the protected-path guard for files init wrote", async () => {
      await seedRepo();
      await addOrigin();

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      expect(result.commit?.paths).toContain("loopsync.json");
      expect(result.verify?.guard?.protectedMatches).toContain("loopsync.json");
      expect(result.verify?.guard?.ok).toBe(true);
      expect(result.verify?.guard?.violations).toEqual([]);
      expect(result.verify?.passed).toBe(true);
      expect(result.passed).toBe(true);
    });

    it("--ready still fails on protected changes init did not write", async () => {
      await seedRepo();
      await addOrigin();
      await writeFixture(dir, "INVARIANTS.md", "# changed by hand\n");
      await git(dir, ["add", "INVARIANTS.md"]);
      await gitCommit(dir, "touch invariants");

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      expect(result.verify?.guard?.violations).toEqual([
        "Protected path modified: INVARIANTS.md",
      ]);
      expect(result.passed).toBe(false);
    });

    it("records main, not the feature branch, when origin/HEAD is unset", async () => {
      await seedRepo();
      await addOrigin({ setHead: false });
      await expect(
        git(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
      ).rejects.toThrow();
      await git(dir, ["checkout", "-q", "-b", "test/loopsync-init"]);

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      const config = JSON.parse(await readFile(join(dir, "loopsync.json"), "utf8"));
      expect(config.project.defaultBranch).toBe("main");
      const originMain = (await git(dir, ["rev-parse", "origin/main"])).trim();
      expect(result.probe?.git.defaultBranch).toBe("main");
      expect(result.verify?.drift.targetRef).toBe("origin/main");
      expect(result.verify?.baseSha).toBe(originMain);
      expect(result.verify?.guard?.changedFiles).toContain("loopsync.json");
      expect(result.passed).toBe(true);
    });

    it("records local main for a local-only repo on a feature branch", async () => {
      await seedRepo();
      await git(dir, ["checkout", "-q", "-b", "test/loopsync-init"]);

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      const config = JSON.parse(await readFile(join(dir, "loopsync.json"), "utf8"));
      expect(config.project.defaultBranch).toBe("main");
      expect(result.verify?.drift.targetRef).toBe("main");
      expect(result.verify?.baseSha).toBe((await git(dir, ["rev-parse", "main"])).trim());
      expect(result.passed).toBe(true);
    });

    it("--verify reports failure while keeping init results", async () => {
      await seedRepo();
      await writeFixture(
        dir,
        "package.json",
        JSON.stringify({ name: "fixture", scripts: { test: "false" } })
      );
      await git(dir, ["commit", "-am", "failing test"]);

      const result = await initAction.handler({ ready: true }, { repoRoot: dir });

      expect(result.commit?.committed).toBe(true);
      expect(result.verify?.passed).toBe(false);
      expect(result.passed).toBe(false);
      expect(result.markdown).toContain("Verify: FAIL");
    });

    it("refuses --commit outside a git repository before writing files", async () => {
      await writeFixture(dir, "package.json", PASSING_PACKAGE_JSON);
      await expect(initAction.handler({ commit: true }, { repoRoot: dir })).rejects.toThrow(
        /needs a git repository/
      );
      expect(await fileExists(join(dir, "AGENTS.md"))).toBe(false);
    });

    it("leaves output unchanged when neither flag is set", async () => {
      await writeFixture(dir, "package.json", PASSING_PACKAGE_JSON);
      const result = await initAction.handler({}, { repoRoot: dir });
      expect(result).not.toHaveProperty("commit");
      expect(result).not.toHaveProperty("markdown");
      expect(result).not.toHaveProperty("passed");
    });
  });
});
