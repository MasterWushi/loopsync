import { copyFile, lstat, mkdir, readFile, readdir, rm, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Stats } from "node:fs";

export const BUNDLED_SKILL_NAMES = [
  "loopsync-run",
  "loopsync-spec",
  "loopsync-plan",
  "loopsync-loop",
  "loopsync-review",
] as const;

export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number];

export type BundledSkillStatus = "created" | "skipped" | "overwritten";

export interface BundledSkillFileResult {
  path: string;
  status: BundledSkillStatus;
}

export interface InstallBundledSkillsOptions {
  force?: boolean;
  claude?: boolean;
  dryRun?: boolean;
  /** Override the shipped `bundled-skills` directory. Tests use this. */
  sourceRoot?: string;
}

export interface InstallBundledSkillsResult {
  files: BundledSkillFileResult[];
  warnings: string[];
}

/**
 * `<package root>/bundled-skills`. Both `src/harnesses/` (tsx, vitest) and
 * `dist/harnesses/` (build) are two levels below the package root.
 */
export function bundledSkillsRoot(override?: string): string {
  return override ?? fileURLToPath(new URL("../../bundled-skills", import.meta.url));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function removeEntry(path: string): Promise<void> {
  const stats = await lstatOrNull(path);
  if (!stats) {
    return;
  }
  if (stats.isDirectory() && !stats.isSymbolicLink()) {
    await rm(path, { recursive: true, force: true });
  } else {
    await unlink(path);
  }
}

/** Source files under a skill, as `/`-separated relative paths, sorted. */
async function listSkillFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listSkillFiles(join(dir, entry.name), relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

/** Copy a skill tree without deleting destination files. */
async function copyTree(sourceDir: string, destDir: string, overwrite: boolean): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = join(sourceDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(source, dest, overwrite);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (!overwrite && (await lstatOrNull(dest))) {
      continue;
    }
    await copyFile(source, dest);
  }
}

/** Relative directory symlink, or a copied skill tree when symlinks are unavailable. */
async function createClaudeMirror(repoRoot: string, name: string): Promise<void> {
  const skillsDir = join(repoRoot, ".claude", "skills");
  await mkdir(skillsDir, { recursive: true });
  const linkPath = join(skillsDir, name);
  const target = ["..", "..", ".agents", "skills", name].join("/");
  try {
    await symlink(target, linkPath, "dir");
  } catch {
    await removeEntry(linkPath);
    await mkdir(linkPath, { recursive: true });
    // Copy the whole skill so nested content such as references/ survives.
    await copyTree(join(repoRoot, ".agents", "skills", name), linkPath, true);
  }
}

export async function installBundledSkills(
  repoRoot: string,
  options: InstallBundledSkillsOptions = {}
): Promise<InstallBundledSkillsResult> {
  const sourceRoot = bundledSkillsRoot(options.sourceRoot);
  const files: BundledSkillFileResult[] = [];
  const warnings: string[] = [];

  for (const name of BUNDLED_SKILL_NAMES) {
    const sourceDir = join(sourceRoot, name);
    const sourceSkill = join(sourceDir, "SKILL.md");
    if (!(await lstatOrNull(sourceSkill))) {
      warnings.push(`Bundled skill ${name} is missing from ${sourceRoot}; skipped.`);
      continue;
    }

    const destinationDir = join(repoRoot, ".agents", "skills", name);
    const destinationSkill = join(destinationDir, "SKILL.md");
    const existing = Boolean(await lstatOrNull(destinationSkill));
    if (existing && !options.force) {
      // Bundled skills are owned by loopsync: sync files whose content changed so a
      // re-run of init upgrades them. Identical files stay untouched.
      const changed: BundledSkillFileResult[] = [];
      for (const relative of await listSkillFiles(sourceDir)) {
        const dest = join(destinationDir, relative);
        const current = await readFile(dest).catch(() => null);
        const next = await readFile(join(sourceDir, relative));
        if (current !== null && current.equals(next)) {
          continue;
        }
        if (!options.dryRun) {
          await mkdir(dirname(dest), { recursive: true });
          await copyFile(join(sourceDir, relative), dest);
        }
        changed.push({
          path: `.agents/skills/${name}/${relative}`,
          status: current === null ? "created" : "overwritten",
        });
      }
      files.push(
        ...(changed.length > 0
          ? changed
          : [{ path: `.agents/skills/${name}/SKILL.md`, status: "skipped" as const }])
      );
    } else {
      if (!options.dryRun) {
        await copyTree(sourceDir, destinationDir, existing);
      }
      // Report every file so `init --commit` stages nested content such as references/.
      for (const relative of await listSkillFiles(sourceDir)) {
        files.push({
          path: `.agents/skills/${name}/${relative}`,
          status: existing ? "overwritten" : "created",
        });
      }
    }

    if (!options.claude) {
      continue;
    }
    const claudePath = join(repoRoot, ".claude", "skills", name);
    const claudeExisting = Boolean(await lstatOrNull(claudePath));
    if (claudeExisting && !options.force) {
      files.push({ path: `.claude/skills/${name}`, status: "skipped" });
      continue;
    }
    if (!options.dryRun) {
      try {
        if (claudeExisting) {
          await removeEntry(claudePath);
        }
        await createClaudeMirror(repoRoot, name);
      } catch (error) {
        warnings.push(`Could not install .claude/skills/${name}: ${errorMessage(error)}`);
        continue;
      }
    }
    files.push({
      path: `.claude/skills/${name}`,
      status: claudeExisting ? "overwritten" : "created",
    });
  }

  return { files, warnings };
}

/** Bundled skills a consumer repo has not committed under `.agents/skills/`. */
export async function missingBundledSkills(repoRoot: string): Promise<BundledSkillName[]> {
  const missing: BundledSkillName[] = [];
  for (const name of BUNDLED_SKILL_NAMES) {
    const skill = join(repoRoot, ".agents", "skills", name, "SKILL.md");
    if (!(await lstatOrNull(skill))) {
      missing.push(name);
    }
  }
  return missing;
}

export function missingBundledSkillsWarning(names: readonly string[]): string {
  return `Bundled skills missing in .agents/skills: ${names.join(", ")}. Run \`loopsync init\` and commit them so worktree workers can load them.`;
}
