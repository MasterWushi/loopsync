import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

export const DEFAULT_BASELINE_PATH = ".loopsync/baseline.json";

export const baselineCheckSchema = z.object({
  exitCode: z.number().int(),
  failureHash: z.string().optional(),
  signatures: z.array(z.string()).default([]),
});

export const baselineFileSchema = z.object({
  version: z.literal(1),
  baseSha: z.string().min(1),
  createdAt: z.string(),
  checks: z.record(z.string(), baselineCheckSchema),
});

export type BaselineCheck = z.infer<typeof baselineCheckSchema>;
export type BaselineFile = z.infer<typeof baselineFileSchema>;

/** Resolve `project.baselinePath` (or the default) relative to the repo root. */
export function resolveBaselinePath(repoRoot: string, configured?: string): string {
  const value = configured?.trim() ? configured.trim() : DEFAULT_BASELINE_PATH;
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

/** Read the baseline file; `null` when it does not exist yet. Malformed files throw. */
export async function readBaselineFile(filePath: string): Promise<BaselineFile | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in baseline file ${filePath}: ${reason}`);
  }
  const parsed = baselineFileSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid baseline file ${filePath}: ${issues}`);
  }
  return parsed.data;
}

/** Lines that look like an error/failure report. Everything else is not a signature. */
const FAILURE_MARKERS =
  /(?:\b(?:errors?|fail(?:ed|ing|ure)?|exceptions?|panics?|fatal)\b|AssertionError|\bERR(?:OR)?!|\bnot ok\b|[✗✘×✖])/i;

const ISO_TIMESTAMP =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const TIME_OF_DAY = /\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const DATE_ONLY = /\b\d{4}-\d{2}-\d{2}\b/g;
const DURATION =
  /\b\d+(?:[.,]\d+)?\s?(?:milliseconds?|msec|ms|seconds?|secs?|sec|s|µs|us|ns)\b/gi;
const LINE_COLUMN = /:\d+:\d+\b/g;

/**
 * Normalize one failure line so runs in different worktrees, at different
 * line:col positions, durations, and timestamps produce the same signature.
 */
export function normalizeFailureLine(
  line: string,
  worktreePaths: string | readonly string[]
): string {
  const paths = (typeof worktreePaths === "string" ? [worktreePaths] : worktreePaths)
    .filter((entry) => entry.length > 0)
    .sort((a, b) => b.length - a.length);
  let normalized = line;
  for (const path of paths) {
    normalized = normalized.split(path).join("<WORKTREE>");
    const windowsPath = path.replaceAll("/", "\\");
    if (windowsPath !== path) {
      normalized = normalized.split(windowsPath).join("<WORKTREE>");
    }
  }
  return normalized
    .replace(ISO_TIMESTAMP, "<TIMESTAMP>")
    .replace(TIME_OF_DAY, "<TIMESTAMP>")
    .replace(DATE_ONLY, "<DATE>")
    .replace(DURATION, "<DURATION>")
    .replace(LINE_COLUMN, ":<LOC>")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract sorted, de-duplicated normalized signatures from raw check output. */
export function extractFailureSignatures(
  rawLog: string,
  worktreePaths: string | readonly string[]
): string[] {
  const signatures = new Set<string>();
  for (const line of rawLog.split(/\r?\n/)) {
    if (!FAILURE_MARKERS.test(line)) {
      continue;
    }
    const normalized = normalizeFailureLine(line, worktreePaths);
    if (normalized) {
      signatures.add(normalized);
    }
  }
  return [...signatures].sort();
}

async function worktreeVariants(worktreePath: string): Promise<string[]> {
  const variants = new Set([worktreePath]);
  try {
    variants.add(await realpath(worktreePath));
  } catch {
    // The worktree may already be gone; the literal path is enough.
  }
  return [...variants];
}

/** Read a check's full log and return its normalized failure signatures. */
export async function collectFailureSignatures(
  fullLogPath: string,
  worktreePath: string
): Promise<string[]> {
  const target = isAbsolute(fullLogPath) ? fullLogPath : resolve(worktreePath, fullLogPath);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  return extractFailureSignatures(raw, await worktreeVariants(worktreePath));
}

export interface BaselineCandidate {
  id: string;
  passed: boolean;
  failureHash?: string;
  fullLogPath: string;
  passedWithBaseline?: boolean;
}

/**
 * A failed check is covered when the baseline recorded the same failure hash,
 * or when every current failure signature was already failing at the base commit.
 */
export async function isCoveredByBaseline(
  result: BaselineCandidate,
  baseline: BaselineFile | null,
  worktreePath: string
): Promise<boolean> {
  if (!baseline || result.passed) {
    return false;
  }
  const entry = baseline.checks[result.id];
  if (!entry || entry.exitCode === 0) {
    return false;
  }
  if (entry.failureHash && result.failureHash && entry.failureHash === result.failureHash) {
    return true;
  }
  // Signatures can only subtract when the baseline recorded some. A failure with no
  // recognizable markers is new information, so fail closed instead of passing vacuously.
  if (entry.signatures.length === 0) {
    return false;
  }
  const signatures = await collectFailureSignatures(result.fullLogPath, worktreePath);
  if (signatures.length === 0) {
    return false;
  }
  const known = new Set(entry.signatures);
  return signatures.every((signature) => known.has(signature));
}

/** Set `passedWithBaseline` on each result; failed checks covered by the baseline pass. */
export async function applyBaselineToResults<T extends BaselineCandidate>(
  results: T[],
  baseline: BaselineFile | null,
  worktreePath: string
): Promise<void> {
  for (const result of results) {
    result.passedWithBaseline = await isCoveredByBaseline(result, baseline, worktreePath);
  }
}
