/**
 * Text for an MCP tool result. The orchestrator reads every byte of it again on each later
 * turn, so keep it small: compact JSON, and no log excerpt for a check that passed (its full
 * log stays at `fullLogPath`, and the receipt keeps the full result). Failed checks keep
 * their excerpt.
 */
export function formatMcpResult(result: unknown): string {
  return JSON.stringify(dropPassedExcerpts(result ?? null));
}

function dropPassedExcerpts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropPassedExcerpts);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const drop = record.passed === true && typeof record.excerpt === "string";
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (drop && key === "excerpt") continue;
    out[key] = dropPassedExcerpts(child);
  }
  return out;
}
