import { z } from "zod";
import { redactSecrets } from "../guards/circuit-breaker.js";
import type { VerificationReceipt } from "../state/store.js";

/**
 * Typed handoff envelopes for the "agent proposes, code disposes" loop.
 *
 * Workers end their final message with a fenced ```json WorkerReport. Parsing is
 * always tolerant: a missing or malformed report yields `{ valid: false }` and
 * never throws, so callers can measure compliance without failing an attempt.
 */

export const workerReportSchema = z.object({
  status: z.enum(["done", "partial", "blocked"]),
  summary: z.string().max(500),
  changedFiles: z.array(z.string()),
  notes: z.string().max(1000).optional(),
});

export type WorkerReport = z.infer<typeof workerReportSchema>;

export interface ParseWorkerReportResult {
  valid: boolean;
  report?: WorkerReport;
  error?: string;
}

export const failureSourceSchema = z.enum(["tier1", "guard", "drift"]);

export type FailureSource = z.infer<typeof failureSourceSchema>;

/** Maximum failure lines kept per envelope; matches the prompt-size budget. */
export const MAX_FAILURE_LINES = 20;
/** Maximum characters kept from one failure line. */
export const MAX_FAILURE_LINE_CHARS = 300;
/** Maximum characters rendered for all failure envelopes in a retry prompt. */
export const DEFAULT_MAX_RENDER_CHARS = 1600;

const FALLBACK_FAILURE_LINES = 10;

export const failureEnvelopeSchema = z.object({
  source: failureSourceSchema,
  checkId: z.string().optional(),
  command: z.string().optional(),
  exitCode: z.number().int().optional(),
  failureHash: z.string().optional(),
  failures: z.array(z.string().max(MAX_FAILURE_LINE_CHARS)).max(MAX_FAILURE_LINES),
  fullLogPath: z.string().optional(),
});

export type FailureEnvelope = z.infer<typeof failureEnvelopeSchema>;

const FENCED_JSON_BLOCK = /```[ \t]*json[ \t]*\r?\n([\s\S]*?)```/gi;
const FAILURE_LINE_PATTERN = /error|fail|assert|expected|exception/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/** The contents of the last fenced ```json block, or undefined when there is none. */
function lastFencedJsonBlock(text: string): string | undefined {
  let last: string | undefined;
  for (const match of text.matchAll(FENCED_JSON_BLOCK)) {
    last = match[1];
  }
  return last;
}

/**
 * The last balanced top-level JSON object in `text`, or undefined when there is
 * none. Braces inside JSON strings are ignored, and unbalanced input simply
 * yields no candidate rather than an error.
 */
function lastBalancedJsonObject(text: string): string | undefined {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let last: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        last = text.slice(start, index + 1);
        start = -1;
      }
    }
  }
  return last;
}

/**
 * Parse the WorkerReport from a worker's stdout. Prefers the last fenced
 * ```json block; when no fence exists, uses the last balanced top-level JSON
 * object. Never throws.
 */
export function parseWorkerReport(stdout: string): ParseWorkerReportResult {
  try {
    if (typeof stdout !== "string" || stdout.trim() === "") {
      return { valid: false, error: "worker report not found" };
    }
    const candidate = lastFencedJsonBlock(stdout) ?? lastBalancedJsonObject(stdout);
    if (candidate === undefined) {
      return { valid: false, error: "worker report not found" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch (error) {
      return { valid: false, error: `malformed worker report JSON: ${errorMessage(error)}` };
    }
    const result = workerReportSchema.safeParse(parsed);
    if (!result.success) {
      return { valid: false, error: zodMessage(result.error) };
    }
    return { valid: true, report: result.data };
  } catch (error) {
    return { valid: false, error: errorMessage(error) };
  }
}

/**
 * Redact secrets before capping. A redaction marker is often longer than the
 * token it replaces, so capping first could leave the line over
 * {@link MAX_FAILURE_LINE_CHARS} after a later redaction pass and make the
 * envelope fail {@link failureEnvelopeSchema}.
 */
function capLine(line: string): string {
  return redactSecrets(line).slice(0, MAX_FAILURE_LINE_CHARS);
}

/**
 * Failure lines for one check: trimmed non-empty lines that mention an error,
 * failure, assertion, expectation, or exception (case-insensitive), deduped and
 * capped at {@link MAX_FAILURE_LINES}. When nothing matches, the last
 * {@link FALLBACK_FAILURE_LINES} non-empty lines are used instead.
 */
export function extractFailureLines(excerpt: string): string[] {
  const lines = excerpt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!FAILURE_LINE_PATTERN.test(line)) {
      continue;
    }
    const capped = capLine(line);
    if (seen.has(capped)) {
      continue;
    }
    seen.add(capped);
    matched.push(capped);
    if (matched.length >= MAX_FAILURE_LINES) {
      break;
    }
  }
  if (matched.length > 0) {
    return matched;
  }
  return lines.slice(-FALLBACK_FAILURE_LINES).map(capLine);
}

/** Cap discrete items (guard violations, drift files) to the envelope limits. */
function capFailureItems(items: string[]): string[] {
  return items
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, MAX_FAILURE_LINES)
    .map(capLine);
}

/**
 * Build compact failure envelopes from a verify receipt. Passed Tier 1 checks
 * produce no envelope; guard violations and drift conflicts each produce one.
 */
export function failureEnvelopesFromReceipt(receipt: VerificationReceipt): FailureEnvelope[] {
  const envelopes: FailureEnvelope[] = [];
  for (const check of receipt.tier1) {
    if (check.passed) {
      continue;
    }
    envelopes.push({
      source: "tier1",
      checkId: check.id,
      command: check.cmd,
      exitCode: check.exitCode,
      ...(check.failureHash ? { failureHash: check.failureHash } : {}),
      failures: extractFailureLines(check.excerpt),
      ...(check.fullLogPath ? { fullLogPath: check.fullLogPath } : {}),
    });
  }
  if (receipt.guard && !receipt.guard.ok) {
    envelopes.push({
      source: "guard",
      failures: capFailureItems(receipt.guard.violations),
    });
  }
  if (receipt.drift.status === "conflicted") {
    envelopes.push({
      source: "drift",
      failures: capFailureItems(receipt.drift.conflictedFiles),
    });
  }
  return envelopes;
}

function renderEnvelope(envelope: FailureEnvelope): string {
  const title = envelope.checkId ? `${envelope.source}: ${envelope.checkId}` : envelope.source;
  const lines = [`## ${title}`];
  const meta: string[] = [];
  if (envelope.command) {
    meta.push(`command: ${envelope.command}`);
  }
  if (envelope.exitCode !== undefined) {
    meta.push(`exit code: ${envelope.exitCode}`);
  }
  if (envelope.failureHash) {
    meta.push(`failure hash: ${envelope.failureHash}`);
  }
  if (meta.length > 0) {
    lines.push(meta.join(" | "));
  }
  if (envelope.fullLogPath) {
    lines.push(`full log: ${envelope.fullLogPath}`);
  }
  for (const failure of envelope.failures) {
    lines.push(`- ${failure}`);
  }
  return lines.join("\n");
}

const TRUNCATION_MARKER = "\n[... failure envelopes truncated ...]";

/**
 * Render failure envelopes for a retry prompt, capped at `maxChars` characters.
 * Returns an empty string when there is nothing to report.
 */
export function renderFailureEnvelopes(
  envelopes: FailureEnvelope[],
  maxChars = DEFAULT_MAX_RENDER_CHARS
): string {
  if (envelopes.length === 0 || maxChars <= 0) {
    return "";
  }
  const text = envelopes.map(renderEnvelope).join("\n\n");
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= TRUNCATION_MARKER.length) {
    return text.slice(0, maxChars);
  }
  return text.slice(0, maxChars - TRUNCATION_MARKER.length).trimEnd() + TRUNCATION_MARKER;
}
