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

export interface DiffGuardOptions {
  baseSha: string;
  headRef?: string;
  protectedPaths?: readonly string[];
  maxDiffFiles?: number;
  maxDiffLines?: number;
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

  const maxDiffFiles = options.maxDiffFiles ?? 40;
  if (stats.count > maxDiffFiles) {
    violations.push(`Diff touches ${stats.count} files (max ${maxDiffFiles})`);
  }

  const maxDiffLines = options.maxDiffLines ?? 2500;
  if (stats.lines > maxDiffLines) {
    violations.push(`Diff changes ${stats.lines} lines (max ${maxDiffLines})`);
  }

  return {
    ok: violations.length === 0,
    changedFiles: stats.files,
    protectedMatches,
    totalFiles: stats.count,
    totalLines: stats.lines,
    violations,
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
