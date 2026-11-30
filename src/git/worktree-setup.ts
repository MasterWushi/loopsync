import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DetectedProject, LoopsyncConfig } from "../adapters/detector.js";
import { runTier1Check, type CommandResult } from "../verify/tier1.js";

const execFileAsync = promisify(execFile);

/** Filesystems do not share dependency directories, so link the detected default. */
const ECOSYSTEM_LINK_PATHS: Partial<Record<DetectedProject["ecosystem"], readonly string[]>> = {
  node: ["node_modules"],
  python: [".venv"],
};

export interface WorktreeSetupResult {
  linkedPaths: string[];
  commands: CommandResult[];
}

export interface WorktreeSetupOptions {
  /** Where setup command logs go; defaults to `.loopsync/logs/worktree-setup` under the repo. */
  logDir?: string;
  /** Loud truncation limit for command excerpts; defaults to the Tier 1 default. */
  maxChars?: number;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

function normalizeLinkPath(raw: string): string {
  const normalized = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || isAbsolute(normalized) || normalized.split(/[\\/]/).includes("..")) {
    throw new Error(
      `Invalid worktree setup linkPath ${JSON.stringify(raw)}: ` +
        "use a relative path inside the repository"
    );
  }
  return normalized;
}

async function defaultLinkPaths(
  repoRoot: string,
  project: DetectedProject
): Promise<string[]> {
  const defaults = ECOSYSTEM_LINK_PATHS[project.ecosystem];
  if (defaults) {
    return [...defaults];
  }
  if (project.ecosystem !== "custom") {
    return [];
  }
  // `detectProject` reports "custom" whenever loopsync config declares Tier 1 checks, which
  // hides the file-based ecosystem. Fall back to the manifests so those repos still link.
  const links: string[] = [];
  if (await pathExists(join(repoRoot, "package.json"))) {
    links.push("node_modules");
  }
  if (await pathExists(join(repoRoot, "pyproject.toml"))) {
    links.push(".venv");
  }
  return links;
}

/**
 * Append patterns to the untracked `<git-common-dir>/info/exclude`, skipping lines that are
 * already present. Tracked files are never edited.
 */
async function ensureInfoExcludeEntries(
  repoRoot: string,
  patterns: readonly string[]
): Promise<void> {
  if (patterns.length === 0) {
    return;
  }
  const commonDir = (
    await runGit(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).trim();
  const excludePath = join(commonDir, "info", "exclude");
  let content = "";
  try {
    content = await readFile(excludePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const existing = new Set(content.split(/\r?\n/));
  const missing = patterns.filter((pattern) => !existing.has(pattern));
  if (missing.length === 0) {
    return;
  }
  await mkdir(dirname(excludePath), { recursive: true });
  const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  await writeFile(excludePath, `${content}${separator}${missing.join("\n")}\n`, "utf8");
}

/**
 * Prepare a newly created worktree so Tier 1 can run: symlink shared dependency directories
 * from the main checkout, record them in `info/exclude`, then run setup commands in the worktree.
 * A command failure throws (id, exit code, log path) and fails the calling operation.
 */
export async function setupWorktree(
  repoRoot: string,
  worktreePath: string,
  config: LoopsyncConfig,
  project: DetectedProject,
  options: WorktreeSetupOptions = {}
): Promise<WorktreeSetupResult> {
  const root = resolve(repoRoot);
  const worktree = resolve(worktreePath);
  const configured = config.worktree.setup.linkPaths;
  const requested = configured
    ? configured.map(normalizeLinkPath)
    : await defaultLinkPaths(root, project);

  const linkedPaths: string[] = [];
  for (const linkPath of requested) {
    const source = join(root, linkPath);
    const target = join(worktree, linkPath);
    if (!(await pathExists(source))) {
      continue; // Nothing to link in the main checkout.
    }
    if (await pathExists(target)) {
      continue; // Already present (for example tracked in the worktree).
    }
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target, process.platform === "win32" ? "junction" : "dir");
    linkedPaths.push(linkPath);
  }

  // A `node_modules/` pattern does not match a symlink; anchor without a trailing slash.
  await ensureInfoExcludeEntries(
    root,
    linkedPaths.map((linkPath) => `/${linkPath}`)
  );

  const logDir = options.logDir ?? join(root, ".loopsync", "logs", "worktree-setup");
  const commands: CommandResult[] = [];
  for (const command of config.worktree.setup.commands) {
    const result = await runTier1Check(
      { id: command.id, cmd: command.cmd, timeoutSec: command.timeoutSec, required: true },
      worktree,
      logDir,
      options.maxChars
    );
    commands.push(result);
    if (!result.passed) {
      const excerpt = result.excerpt.trim();
      throw new Error(
        `Worktree setup command "${command.id}" failed with exit code ${result.exitCode}; ` +
          `full log saved to ${result.fullLogPath}` +
          (excerpt ? `\n${excerpt}` : "")
      );
    }
  }

  return { linkedPaths, commands };
}
