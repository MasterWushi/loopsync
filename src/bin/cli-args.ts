/**
 * Parse one CLI value for an array-typed flag.
 *
 * A JSON array string (`--criteria '["first","second"]'`) preserves commas inside an
 * entry; otherwise the legacy comma-separated form (`--owned-paths a,b`) applies.
 * MCP clients pass real arrays and never reach this function.
 */
export function parseArrayFlag(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON array for an array flag: ${trimmed}`);
    }
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
      throw new Error("Array flags in JSON form must be an array of strings.");
    }
    return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
