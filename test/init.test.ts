import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initAction } from "../src/actions/init.js";
import { loopsyncConfigSchema } from "../src/adapters/detector.js";
import { BUNDLED_SKILL_NAMES } from "../src/harnesses/skills.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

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
    expect(result.files.slice(0, 3)).toEqual([
      { path: "AGENTS.md", status: "created" },
      { path: "CLAUDE.md", status: "created" },
      { path: "loopsync.json", status: "created" },
    ]);
    expect(result.warnings).toEqual([]);

    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("Detected ecosystem: `node`");
    expect(agents).toContain("`npm run test`");
    expect(agents).toContain("`INVARIANTS.md`");
    expect(agents).toContain("npm ci");
    expect(agents.split("\n").length).toBeLessThanOrEqual(100);

    const claude = await readFile(join(dir, "CLAUDE.md"), "utf8");
    expect(claude).toContain("Read `AGENTS.md` first");
    expect(claude).toContain("`INVARIANTS.md`");
    expect(claude.trimEnd().split("\n").length).toBeLessThanOrEqual(5);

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

  it("skips existing files without force", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "AGENTS.md", "# keep me\n");

    const result = await initAction.handler({}, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "skipped" });
    expect(result.files[1]).toEqual({ path: "CLAUDE.md", status: "created" });
    expect(result.files[2]).toEqual({ path: "loopsync.json", status: "created" });
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("# keep me\n");
  });

  it("overwrites existing files with force", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);
    await writeFixture(dir, "AGENTS.md", "# keep me\n");

    const result = await initAction.handler({ force: true }, { repoRoot: dir });

    expect(result.files[0]).toEqual({ path: "AGENTS.md", status: "overwritten" });
    const agents = await readFile(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("# AGENTS.md");
    expect(agents).not.toContain("keep me");
  });

  it("writes nothing on a dry run", async () => {
    await writeFixture(dir, "package.json", PACKAGE_JSON);

    const result = await initAction.handler({ dryRun: true }, { repoRoot: dir });

    expect(result.files.slice(0, 3).map((file) => file.status)).toEqual([
      "created",
      "created",
      "created",
    ]);
    expect(result.files.every((file) => file.status === "created")).toBe(true);
    expect(result.warnings).toContain("Dry run: no files were written.");
    for (const name of ["AGENTS.md", "CLAUDE.md", "loopsync.json"]) {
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
});
