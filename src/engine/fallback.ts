import type { HarnessResult } from "../harnesses/types.js";

/**
 * Text harness CLIs emit when their OAuth session is missing or stale. Deliberately excludes
 * bare `401` and bare `unauthorized`: a worker's transcript can mention those while editing auth
 * code or reading test output, and that is a task failure, not an authentication failure.
 */
export const AUTH_FAILURE_PATTERN =
  /not logged in|please (run )?.{0,20}login|invalid (x-)?api[- ]key|invalid bearer token|authentication (failed|error|required)|\b401\b[^\n]{0,40}(unauthorized|authentication)|oauth token (has )?expired|credentials? (not found|missing)/i;

/**
 * How many trailing non-empty output lines are scanned for auth text. Claude's stdout is a
 * stream-json transcript, so auth failures show up at the end while earlier tool output may
 * contain unrelated "401" or "unauthorized" strings.
 */
export const AUTH_FAILURE_LINE_LIMIT = 20;

/** One harness/model pair a builder role may launch. */
export interface LaunchCandidate {
  harness: string;
  model: string;
  provider?: string;
  reasoningEffort?: string;
}

/** Outcome of a single candidate launch inside {@link launchWithFallback}. */
export interface FallbackAttempt {
  candidate: LaunchCandidate;
  outcome: "launch_error" | "auth_failure" | "ok" | "task_failure";
  reason?: string;
}

const MAX_REASON_CHARS = 200;

function clip(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_REASON_CHARS
    ? `${collapsed.slice(0, MAX_REASON_CHARS - 1)}…`
    : collapsed;
}

/** Last {@link AUTH_FAILURE_LINE_LIMIT} non-empty lines of a harness output stream. */
function trailingLines(text: string | undefined): string[] {
  if (text === undefined || text.length === 0) return [];
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-AUTH_FAILURE_LINE_LIMIT);
}

function firstMatchingLine(result: HarnessResult): string | undefined {
  for (const text of [result.excerpt, result.stdout]) {
    const line = trailingLines(text).find((candidate) => AUTH_FAILURE_PATTERN.test(candidate));
    if (line !== undefined) return clip(line);
  }
  return undefined;
}

function resultReason(result: HarnessResult): string | undefined {
  const line = firstMatchingLine(result);
  if (line !== undefined) return line;
  const excerpt = result.excerpt.trim();
  if (excerpt.length > 0) return clip(excerpt);
  return undefined;
}

/**
 * True when a harness exited nonzero with auth text near the end of its output. Only the last
 * {@link AUTH_FAILURE_LINE_LIMIT} non-empty lines of the excerpt and stdout are inspected, so a
 * task failure whose transcript merely mentions "401" or "unauthorized" is not misclassified. A
 * timeout is never an auth failure: the CLI may have printed the text before hanging, and
 * retrying elsewhere would hide it.
 */
export function isAuthFailure(result: HarnessResult): boolean {
  if (result.exitCode === 0 || result.timedOut) return false;
  return [result.excerpt, result.stdout].some((text) =>
    trailingLines(text).some((line) => AUTH_FAILURE_PATTERN.test(line)),
  );
}

function describeCandidate(candidate: LaunchCandidate): string {
  return `${candidate.harness}/${candidate.model}`;
}

/**
 * Try harness candidates in order. The next candidate starts only when the current one fails to
 * launch (the launch function throws) or fails to authenticate. Any other nonzero exit is a task
 * failure and is returned as-is: retrying it on another harness would hide real work failures.
 */
export async function launchWithFallback<R extends HarnessResult>(
  candidates: LaunchCandidate[],
  launch: (candidate: LaunchCandidate) => Promise<R>,
): Promise<{ result: R; candidate: LaunchCandidate; attempts: FallbackAttempt[] }> {
  if (candidates.length === 0) {
    throw new Error("launchWithFallback requires at least one candidate");
  }

  const attempts: FallbackAttempt[] = [];
  for (const candidate of candidates) {
    let result: R;
    try {
      result = await launch(candidate);
    } catch (error) {
      attempts.push({
        candidate,
        outcome: "launch_error",
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    if (isAuthFailure(result)) {
      attempts.push({
        candidate,
        outcome: "auth_failure",
        reason: resultReason(result) ?? "authentication failed",
      });
      continue;
    }

    const outcome = result.exitCode === 0 ? "ok" : "task_failure";
    attempts.push({
      candidate,
      outcome,
      ...(outcome === "task_failure" ? { reason: resultReason(result) ?? `exit code ${result.exitCode}` } : {}),
    });
    return { result, candidate, attempts };
  }

  const detail = attempts
    .map((attempt) => `${describeCandidate(attempt.candidate)}: ${attempt.reason ?? attempt.outcome}`)
    .join("; ");
  throw new Error(`All harness candidates failed to launch or authenticate. ${detail}`);
}
