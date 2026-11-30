import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface FailureHashDecision {
  abort: boolean;
  reason?: string;
}

/**
 * Circuit breaker for a task that keeps failing in exactly the same way.
 * Returns abort when the trailing `abortAfter` hashes (including the new one)
 * are all identical. A different hash resets the run.
 */
export function evaluateFailureHash(
  failureHashes: readonly string[],
  failureHash: string,
  abortAfter = 3
): FailureHashDecision {
  if (abortAfter < 1) {
    throw new Error("abortAfter must be at least 1");
  }
  if (!failureHash) {
    return { abort: false };
  }
  const recent = [...failureHashes, failureHash].slice(-abortAfter);
  if (recent.length >= abortAfter && recent.every((hash) => hash === failureHash)) {
    return {
      abort: true,
      reason: `Identical failure hash ${failureHash} repeated ${abortAfter} times`,
    };
  }
  return { abort: false };
}

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/g;

/**
 * Small glob -> RegExp helper for `**`, `*` and `?`.
 * `**` crosses path separators (including zero segments when followed by `/`),
 * `*` and `?` never do. Matching is case-sensitive.
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "^";
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("**/", index)) {
      out += "(?:.*/)?";
      index += 3;
      continue;
    }
    if (pattern.startsWith("**", index)) {
      out += ".*";
      index += 2;
      continue;
    }
    const char = pattern[index];
    if (char === "*") {
      out += "[^/]*";
      index += 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    out += char.replace(REGEX_SPECIAL, "\\$&");
    index += 1;
  }
  out += "$";
  return new RegExp(out);
}

export function matchesGlob(relativePath: string, globs: readonly string[]): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}

/** The literal part of a glob before its first `*` or `?` (for example `.github/workflows/`). */
export function globStaticPrefix(glob: string): string {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const wildcard = normalized.search(/[*?]/);
  return wildcard < 0 ? normalized : normalized.slice(0, wildcard);
}

export interface ProtectedOwnedPath {
  taskId: string;
  ownedPath: string;
  protectedPattern: string;
}

/**
 * Find ownedPaths entries that a worker could never change because the protected-path guard
 * rejects them: an entry that matches a protected glob, or a glob entry (for example
 * `.github/**` or `**`) that covers a protected pattern's static prefix.
 */
export function findProtectedOwnedPaths(
  tasks: readonly { id: string; ownedPaths: readonly string[] }[],
  protectedPaths: readonly string[]
): ProtectedOwnedPath[] {
  const found: ProtectedOwnedPath[] = [];
  for (const task of tasks) {
    for (const ownedPath of task.ownedPaths) {
      for (const protectedPattern of protectedPaths) {
        if (
          matchesGlob(ownedPath, [protectedPattern]) ||
          matchesGlob(globStaticPrefix(protectedPattern), [ownedPath])
        ) {
          found.push({ taskId: task.id, ownedPath, protectedPattern });
          break;
        }
      }
    }
  }
  return found;
}

/** Throw when any task owns a protected path; never drop the path silently. */
export function assertNoProtectedOwnedPaths(
  tasks: readonly { id: string; ownedPaths: readonly string[] }[],
  protectedPaths: readonly string[]
): void {
  const found = findProtectedOwnedPaths(tasks, protectedPaths);
  if (found.length === 0) {
    return;
  }
  const lines = found.map(
    (entry) =>
      `Task ${entry.taskId} ownedPaths entry ${JSON.stringify(entry.ownedPath)} matches ` +
      `protected pattern ${JSON.stringify(entry.protectedPattern)}.`
  );
  throw new Error(
    `${lines.join("\n")}\nThe protected-path guard rejects any worker change to these paths. ` +
      "Fix: remove the entry or narrow it (for example `src/**`) with `task set --owned-paths`, " +
      "or change the protected file outside loopsync."
  );
}

export interface DiffGuardOptions {
  baseSha: string;
  headRef?: string;
  protectedPaths?: readonly string[];
  maxDiffFiles?: number;
  maxDiffLines?: number;
  /** Warn when the diff reaches this share of maxDiffFiles or maxDiffLines (default 0.8). */
  diffWarnRatio?: number;
  /** Exact repo-relative paths that may match a protected glob without a violation. */
  exemptPaths?: readonly string[];
}

export interface DiffGuardResult {
  ok: boolean;
  changedFiles: string[];
  protectedMatches: string[];
  totalFiles: number;
  totalLines: number;
  violations: string[];
  /** Near-limit notices: the diff is at or above diffWarnRatio of a size limit, not over it. */
  warnings?: string[];
}

function diffLimitHelp(baseSha: string): string {
  return (
    `The limit counts the whole run diff since base ${baseSha.slice(0, 12)}, not only the last ` +
    "change. To continue: land the verified work and start a new run for the rest, or raise " +
    "guards.maxDiffLines / guards.maxDiffFiles in loopsync.json."
  );
}

function expandRenamePaths(raw: string): string[] {
  if (!raw.includes(" => ")) {
    return [raw];
  }
  const braced = raw.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braced) {
    return [`${braced[1]}${braced[2]}${braced[4]}`, `${braced[1]}${braced[3]}${braced[4]}`];
  }
  return raw.split(" => ");
}

function parseNumstat(stdout: string): { files: string[]; lines: number; count: number } {
  const files: string[] = [];
  let lines = 0;
  let count = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const columns = line.split("\t");
    if (columns.length < 3) {
      continue;
    }
    const added = columns[0] === "-" ? 0 : Number.parseInt(columns[0], 10) || 0;
    const deleted = columns[1] === "-" ? 0 : Number.parseInt(columns[1], 10) || 0;
    lines += added + deleted;
    count += 1;
    for (const path of expandRenamePaths(columns.slice(2).join("\t"))) {
      if (path && !files.includes(path)) {
        files.push(path);
      }
    }
  }
  return { files, lines, count };
}

/** Protected-path and blast-radius guard over `git diff --numstat <base>..HEAD`. */
export async function checkDiffGuard(
  cwd: string,
  options: DiffGuardOptions
): Promise<DiffGuardResult> {
  const headRef = options.headRef ?? "HEAD";
  const { stdout } = await execFileAsync(
    "git",
    ["diff", "--numstat", `${options.baseSha}..${headRef}`],
    { cwd, maxBuffer: 16 * 1024 * 1024 }
  );
  const stats = parseNumstat(stdout);
  const protectedPaths = options.protectedPaths ?? [];
  const protectedMatches = stats.files.filter((file) => matchesGlob(file, protectedPaths));
  const violations: string[] = [];

  const exempt = new Set(options.exemptPaths ?? []);
  const blockedMatches = protectedMatches.filter((file) => !exempt.has(file));
  for (const file of blockedMatches) {
    violations.push(`Protected path modified: ${file}`);
  }

  const warnings: string[] = [];
  const ratio = options.diffWarnRatio ?? 0.8;
  const help = diffLimitHelp(options.baseSha);
  const sizeCheck = (current: number, max: number, unit: string, verb: string) => {
    if (current > max) {
      violations.push(`Diff ${verb} ${current} ${unit} (max ${max}). ${help}`);
    } else if (current >= Math.ceil(max * ratio)) {
      warnings.push(
        `Run diff is near the size limit: ${current} of max ${max} ${unit} ` +
          `(${Math.round((current / max) * 100)}%, warn at ${Math.round(ratio * 100)}%). ` +
          "Consider landing the verified work before you add more."
      );
    }
  };
  sizeCheck(stats.count, options.maxDiffFiles ?? 40, "files", "touches");
  sizeCheck(stats.lines, options.maxDiffLines ?? 2500, "lines", "changes");

  return {
    ok: violations.length === 0,
    changedFiles: stats.files,
    protectedMatches,
    totalFiles: stats.count,
    totalLines: stats.lines,
    violations,
    warnings,
  };
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bght_[A-Za-z0-9]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bgh[pous]_[A-Za-z0-9]{20,}\b/g, "[REDACTED:github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED:github-pat]"],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED:anthropic-key]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:openai-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]"],
];

/** Remove common credential shapes before text reaches logs, receipts or PR bodies. */
export function redactSecrets(text: string): string {
  return redactSecretsCounted(text).text;
}

/** Same as `redactSecrets`, plus the number of replacements made. */
export function redactSecretsCounted(text: string): { text: string; count: number } {
  let redacted = text;
  let count = 0;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, () => {
      count += 1;
      return replacement;
    });
  }
  return { text: redacted, count };
}
