// Pure parser for Claude Code `--output-format stream-json` worker output.
// Returns the `attempt.metrics` fields (SPEC AC-1). It never throws.

export interface ClaudeStreamUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ClaudePermissionDenial {
  toolName: string;
  count: number;
  /** Tool inputs, in stream order. Present only when content capture is on. */
  toolInputs?: unknown[];
}

export interface ClaudeAttemptMetrics {
  sessionId: string | null;
  /** The result subtype, or "missing" when the stream has no result message. */
  subtype: string;
  isError: boolean | null;
  numTurns: number | null;
  durationMs: number | null;
  durationApiMs: number | null;
  totalCostUsd: number | null;
  usage: ClaudeStreamUsage;
  modelUsage: Record<string, unknown> | null;
  /** cacheRead / (input + cacheRead + cacheCreation); null when the sum is 0. */
  cacheHitRate: number | null;
  permissionDenials: ClaudePermissionDenial[];
  /** Count of non-empty lines that are not a JSON object. */
  parseErrors: number;
}

export interface ParseClaudeStreamOptions {
  /** Include permission-denial tool inputs (telemetry.content). */
  content?: boolean;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  return numberOrNull(value) ?? 0;
}

export function parseClaudeStream(
  text: string,
  options: ParseClaudeStreamOptions = {},
): ClaudeAttemptMetrics {
  let parseErrors = 0;
  let result: JsonObject | null = null;
  let sessionId: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parseErrors += 1;
      continue;
    }
    if (!isObject(parsed)) {
      parseErrors += 1;
      continue;
    }
    if (sessionId === null && typeof parsed.session_id === "string") {
      sessionId = parsed.session_id;
    }
    // The last result message wins.
    if (parsed.type === "result") result = parsed;
  }

  const rawUsage = isObject(result?.usage) ? result.usage : {};
  const usage: ClaudeStreamUsage = {
    inputTokens: count(rawUsage.input_tokens),
    outputTokens: count(rawUsage.output_tokens),
    cacheReadTokens: count(rawUsage.cache_read_input_tokens),
    cacheCreationTokens: count(rawUsage.cache_creation_input_tokens),
  };
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;

  return {
    sessionId:
      result && typeof result.session_id === "string" ? result.session_id : sessionId,
    subtype: result && typeof result.subtype === "string" ? result.subtype : "missing",
    isError: result && typeof result.is_error === "boolean" ? result.is_error : null,
    numTurns: numberOrNull(result?.num_turns),
    durationMs: numberOrNull(result?.duration_ms),
    durationApiMs: numberOrNull(result?.duration_api_ms),
    totalCostUsd: numberOrNull(result?.total_cost_usd),
    usage,
    modelUsage: isObject(result?.modelUsage) ? result.modelUsage : null,
    cacheHitRate: promptTokens > 0 ? usage.cacheReadTokens / promptTokens : null,
    permissionDenials: summarizeDenials(result?.permission_denials, options.content === true),
    parseErrors,
  };
}

function summarizeDenials(value: unknown, content: boolean): ClaudePermissionDenial[] {
  if (!Array.isArray(value)) return [];
  const byTool = new Map<string, ClaudePermissionDenial>();
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const toolName = typeof entry.tool_name === "string" ? entry.tool_name : "unknown";
    let denial = byTool.get(toolName);
    if (!denial) {
      denial = content ? { toolName, count: 0, toolInputs: [] } : { toolName, count: 0 };
      byTool.set(toolName, denial);
    }
    denial.count += 1;
    if (content) denial.toolInputs?.push(entry.tool_input ?? null);
  }
  return [...byTool.values()];
}
