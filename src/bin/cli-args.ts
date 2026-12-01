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

/**
 * Store one CLI flag value in the action input.
 *
 * The `roles` key is repeatable: each `--role` flag adds one entry, in order, and the
 * value is never split on commas because it can contain `,fallback=...`. All other keys
 * keep the last-value-wins behavior.
 */
export function storeFlagValue(input: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "roles" && typeof value === "string") {
    const existing = input[key];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      input[key] = [value];
    }
    return;
  }
  input[key] = value;
}

/**
 * Parse one CLI value for an object-typed flag, for example
 * `--review '{"passed":true,"reviewer":"alice","summary":"ok"}'`.
 * MCP clients pass real objects and never reach this function.
 */
export function parseObjectFlag(value: string): Record<string, unknown> {
  const trimmed = value.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`Invalid JSON object for an object flag: ${trimmed}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Object flags in JSON form must be an object.");
  }
  return parsed as Record<string, unknown>;
}
