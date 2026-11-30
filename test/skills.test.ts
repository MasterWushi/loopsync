import { access, lstat, readFile, readlink, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUNDLED_SKILL_NAMES,
  bundledSkillsRoot,
  installBundledSkills,
  missingBundledSkills,
  missingBundledSkillsWarning,
} from "../src/harnesses/skills.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readSource(name: string): Promise<string> {
  return readFile(join(bundledSkillsRoot(), name, "SKILL.md"), "utf8");
}

describe("bundled skills", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-skills-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("resolves the bundled skills root with every bundled skill", async () => {
    const root = bundledSkillsRoot();
    expect((await lstat(root)).isDirectory()).toBe(true);
    for (const name of BUNDLED_SKILL_NAMES) {
      await access(join(root, name, "SKILL.md"));
    }
  });

  it("installs every bundled skill into .agents/skills", async () => {
    const result = await installBundledSkills(dir);

    expect(result.warnings).toEqual([]);
    expect(
      result.files.filter((file) => file.path.endsWith("/SKILL.md"))
    ).toEqual(
      BUNDLED_SKILL_NAMES.map((name) => ({
        path: `.agents/skills/${name}/SKILL.md`,
        status: "created",
      }))
    );
    expect(result.files).toContainEqual({
      path: ".agents/skills/loopsync-run/references/quick.md",
      status: "created",
    });
    for (const name of BUNDLED_SKILL_NAMES) {
      const installed = await readFile(
        join(dir, ".agents", "skills", name, "SKILL.md"),
        "utf8"
      );
      expect(installed).toBe(await readSource(name));
    }

    const quick = await readFile(
      join(dir, ".agents", "skills", "loopsync-run", "references", "quick.md"),
      "utf8"
    );
    expect(quick).toBe(
      await readFile(
        join(bundledSkillsRoot(), "loopsync-run", "references", "quick.md"),
        "utf8"
      )
    );
  });

  it("updates a changed bundled skill file without force and skips identical ones", async () => {
    await installBundledSkills(dir);
    await writeFixture(dir, ".agents/skills/loopsync-spec/SKILL.md", "modified\n");

    const result = await installBundledSkills(dir);

    expect(result.files).toContainEqual({
      path: ".agents/skills/loopsync-spec/SKILL.md",
      status: "overwritten",
    });
    expect(result.files).toContainEqual({
      path: ".agents/skills/loopsync-plan/SKILL.md",
      status: "skipped",
    });
    expect(
      await readFile(join(dir, ".agents", "skills", "loopsync-spec", "SKILL.md"), "utf8")
    ).toBe(await readFile(join(bundledSkillsRoot(), "loopsync-spec", "SKILL.md"), "utf8"));
  });

  it("overwrites with force", async () => {
    await writeFixture(dir, ".agents/skills/loopsync-spec/SKILL.md", "modified\n");

    const result = await installBundledSkills(dir, { force: true });

    expect(result.files).toContainEqual({
      path: ".agents/skills/loopsync-spec/SKILL.md",
      status: "overwritten",
    });
    expect(
      await readFile(join(dir, ".agents", "skills", "loopsync-spec", "SKILL.md"), "utf8")
    ).toBe(await readSource("loopsync-spec"));
  });

  it("writes nothing on a dry run", async () => {
    const result = await installBundledSkills(dir, { dryRun: true, claude: true });

    expect(result.files.every((file) => file.status === "created")).toBe(true);
    expect(result.files).toContainEqual({
      path: ".agents/skills/loopsync-run/references/quick.md",
      status: "created",
    });
    expect(
      result.files.filter((file) => file.path.startsWith(".claude/skills/"))
    ).toHaveLength(BUNDLED_SKILL_NAMES.length);
    expect(await fileExists(join(dir, ".agents"))).toBe(false);
    expect(await fileExists(join(dir, ".claude"))).toBe(false);
  });

  it("mirrors skills into .claude/skills as relative symlinks", async () => {
    const result = await installBundledSkills(dir, { claude: true });

    for (const name of BUNDLED_SKILL_NAMES) {
      const linkPath = join(dir, ".claude", "skills", name);
      const stats = await lstat(linkPath);
      if (stats.isSymbolicLink()) {
        expect(await readlink(linkPath)).toBe(`../../.agents/skills/${name}`);
        expect(await realpath(linkPath)).toBe(
          await realpath(join(dir, ".agents", "skills", name))
        );
      } else {
        expect(await readFile(join(linkPath, "SKILL.md"), "utf8")).toBe(await readSource(name));
      }
      expect(result.files).toContainEqual({
        path: `.claude/skills/${name}`,
        status: "created",
      });
    }

    // Nested skill content survives the mirror, including when symlinks are unavailable.
    expect(
      await readFile(
        join(dir, ".claude", "skills", "loopsync-run", "references", "quick.md"),
        "utf8"
      )
    ).toBe(
      await readFile(
        join(bundledSkillsRoot(), "loopsync-run", "references", "quick.md"),
        "utf8"
      )
    );
  });

  it("keeps an existing .claude entry without force", async () => {
    await writeFixture(dir, ".claude/skills/loopsync-spec/SKILL.md", "custom\n");

    const result = await installBundledSkills(dir, { claude: true });

    expect(result.files).toContainEqual({
      path: ".claude/skills/loopsync-spec",
      status: "skipped",
    });
    expect(
      await readFile(join(dir, ".claude", "skills", "loopsync-spec", "SKILL.md"), "utf8")
    ).toBe("custom\n");
  });

  it("replaces only the selected .claude entry with force", async () => {
    await writeFixture(dir, ".claude/skills/loopsync-spec/SKILL.md", "custom\n");
    await writeFixture(dir, ".claude/skills/keep.txt", "keep\n");

    const result = await installBundledSkills(dir, { force: true, claude: true });
    const linkPath = join(dir, ".claude", "skills", "loopsync-spec");

    expect(result.files).toContainEqual({
      path: ".claude/skills/loopsync-spec",
      status: "overwritten",
    });
    expect(await readFile(join(linkPath, "SKILL.md"), "utf8")).toBe(
      await readSource("loopsync-spec")
    );
    expect(await readFile(join(dir, ".claude", "skills", "keep.txt"), "utf8")).toBe("keep\n");
  });

  it("warns about a missing source skill instead of throwing", async () => {
    const sourceRoot = join(dir, "source");
    await writeFixture(sourceRoot, "loopsync-spec/SKILL.md", "spec source\n");

    const result = await installBundledSkills(dir, { sourceRoot });

    expect(result.files).toEqual([
      { path: ".agents/skills/loopsync-spec/SKILL.md", status: "created" },
    ]);
    expect(result.warnings).toHaveLength(4);
    expect(result.warnings.join("\n")).toContain("loopsync-plan");
    expect(result.warnings[0]).toContain("missing");
    expect(await fileExists(join(dir, ".agents/skills/loopsync-plan/SKILL.md"))).toBe(false);
  });

  it("reports missing bundled skills", async () => {
    expect(await missingBundledSkills(dir)).toEqual([...BUNDLED_SKILL_NAMES]);

    await installBundledSkills(dir);
    expect(await missingBundledSkills(dir)).toEqual([]);

    await rm(join(dir, ".agents", "skills", "loopsync-plan", "SKILL.md"));
    expect(await missingBundledSkills(dir)).toEqual(["loopsync-plan"]);
  });

  it("builds the start warning", () => {
    expect(missingBundledSkillsWarning(["loopsync-plan", "loopsync-review"])).toBe(
      "Bundled skills missing in .agents/skills: loopsync-plan, loopsync-review. " +
        "Run `loopsync init` and commit them so worktree workers can load them."
    );
  });
});
