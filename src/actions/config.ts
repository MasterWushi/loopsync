import { z } from "zod";
import { defineAction } from "./define-action.js";
import {
  globalConfigPath,
  globalConfigSchema,
  readGlobalConfig,
  writeGlobalConfig,
} from "../config/roles.js";

export const configInputSchema = z
  .object({
    op: z.enum(["get", "set"]),
    key: z.string().min(1),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })
  .strict();

export type ConfigInput = z.infer<typeof configInputSchema>;

export interface ConfigGetResult {
  op: "get";
  path: string;
  key: string;
  /** Stored value in `<loopsync home>/config.json`, or null when unset. */
  value: unknown;
}

export interface ConfigSetResult {
  op: "set";
  path: string;
  key: string;
  value: unknown;
  previous: unknown;
}

export type ConfigResult = ConfigGetResult | ConfigSetResult;

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function keySegments(key: string): string[] {
  const segments = key.split(".");
  if (segments.some((segment) => segment.length === 0 || FORBIDDEN_SEGMENTS.has(segment))) {
    throw new Error(`Invalid config key ${JSON.stringify(key)}. Use a dotted key like roles.builder.model.`);
  }
  return segments;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getPath(root: unknown, segments: string[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  return current ?? null;
}

function setPath(root: Record<string, unknown>, segments: string[], value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(root);
  let current = copy;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (!isRecord(next)) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]] = value;
  return copy;
}

/** Candidate values for a CLI string: its JSON reading first (numbers, booleans, arrays), then the raw string. */
function candidateValues(value: string | number | boolean): unknown[] {
  if (typeof value !== "string") return [value];
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed === value ? [value] : [parsed, value];
  } catch {
    return [value];
  }
}

/** Get or set a dotted key in `<loopsync home>/config.json`. Writes are atomic and validated. */
export async function runConfig(
  input: ConfigInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConfigResult> {
  const path = globalConfigPath(env);
  const segments = keySegments(input.key);
  const current = (await readGlobalConfig(env)) as Record<string, unknown>;
  const previous = getPath(current, segments);
  if (input.op === "get") {
    return { op: "get", path, key: input.key, value: previous };
  }
  if (input.value === undefined) {
    throw new Error("config set needs a value: loopsync config set <key> <value>");
  }
  let lastError = "";
  for (const candidate of candidateValues(input.value)) {
    const next = setPath(current, segments, candidate);
    const result = globalConfigSchema.safeParse(next);
    if (result.success) {
      await writeGlobalConfig(result.data, env);
      return { op: "set", path, key: input.key, value: candidate, previous };
    }
    lastError = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }
  throw new Error(`Invalid value for ${input.key}: ${lastError}`);
}

export const configAction = defineAction({
  name: "config",
  description: "Get or set a dotted key in the global loopsync config (config get <key>, config set <key> <value>).",
  inputSchema: configInputSchema,
  handler: async (input) => runConfig(input),
});
