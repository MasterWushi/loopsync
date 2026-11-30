import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Tier1Check } from "../adapters/detector.js";
import { matchesGlob } from "../guards/circuit-breaker.js";

const execFileAsync = promisify(execFile);

export type VerifyMode = "quick" | "full";

/** Why a check ran its full `cmd` instead of its `quick` command. */
export type FullReason =
  | "mode-full"
  | "no-quick"
  | "no-changes"
  | "full-suite-pattern"
  | "deleted-file"
  | "too-many-files";

/** Above this many changed files a quick check runs its full `cmd`. */
export const QUICK_MAX_CHANGED_FILES = 200;

export const CHANGED_FILES_PLACEHOLDER = "{changedFiles}";

/** Quote one argument for a POSIX shell: wrap in `'` and write each `'` as `'\''`. */
export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Replace every `{changedFiles}` in `template` with the files as single-quoted arguments. */
export function substituteChangedFiles(template: string, files: readonly string[]): string {
  // split/join, not replaceAll: a string replacement would expand `$&`, `$$`, etc. in file names.
  return template.split(CHANGED_FILES_PLACEHOLDER).join(files.map(shellQuote).join(" "));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** Split NUL-separated `-z` output; paths are raw (git does not quote them). */
function paths(text: string): string[] {
  return text.split("\0").filter((path) => path.length > 0);
}

/**
 * Files changed against `baseSha`: committed, staged, and unstaged changes
 * (`git diff --name-only --no-renames <base>`) plus untracked, not-ignored files.
 * Deduplicated and sorted. Without a base, only working-tree changes against HEAD count.
 */
export async function listChangedFiles(cwd: string, baseSha: string | null | undefined): Promise<string[]> {
  const diffArgs = ["diff", "--name-only", "--no-renames", "-z", baseSha || "HEAD", "--"];
  const [diff, untracked] = await Promise.all([
    git(cwd, diffArgs),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  // loopsync's own runtime state is never part of the change, even when not gitignored.
  const changed = [...paths(diff), ...paths(untracked)].filter(
    (path) => !path.startsWith(".loopsync/")
  );
  return [...new Set(changed)].sort();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface QuickPlan {
  mode: VerifyMode;
  /** The command to run: `quick` with files substituted, or the full `cmd`. */
  cmd: string;
  /** Set when `mode` is "quick". */
  changedFileCount?: number;
  /** Set when `mode` is "full". */
  fullReason?: FullReason;
}

export interface QuickContext {
  cwd: string;
  changedFiles: readonly string[];
  fullSuitePatterns: readonly string[];
}

/** Find the reason to run full checks for this change set, or null when quick is safe. */
export async function quickFallbackReason(context: QuickContext): Promise<FullReason | null> {
  const files = context.changedFiles;
  if (files.length === 0) return "no-changes";
  if (files.length > QUICK_MAX_CHANGED_FILES) return "too-many-files";
  if (files.some((file) => matchesGlob(file, context.fullSuitePatterns))) {
    return "full-suite-pattern";
  }
  for (const file of files) {
    if (!(await pathExists(join(context.cwd, file)))) return "deleted-file";
  }
  return null;
}

/** Decide which command one check runs. `fallback` comes from `quickFallbackReason`. */
export function planCheck(
  check: Tier1Check,
  mode: VerifyMode,
  changedFiles: readonly string[],
  fallback: FullReason | null
): QuickPlan {
  if (mode === "full") return { mode: "full", cmd: check.cmd, fullReason: "mode-full" };
  if (!check.quick) return { mode: "full", cmd: check.cmd, fullReason: "no-quick" };
  if (fallback) return { mode: "full", cmd: check.cmd, fullReason: fallback };
  return {
    mode: "quick",
    cmd: substituteChangedFiles(check.quick, changedFiles),
    changedFileCount: changedFiles.length,
  };
}
