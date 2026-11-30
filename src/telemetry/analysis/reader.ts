import { readFile } from "node:fs/promises";
import { TELEMETRY_SCHEMA_VERSION } from "../writer.js";

/** A telemetry record as read back from disk. Only `schema`, `ts`, and `kind` are checked. */
export interface ReadRecord {
  readonly schema: number;
  readonly ts: string;
  readonly runId?: string;
  readonly kind: string;
  readonly taskId?: string;
  readonly attempt?: number;
  readonly wave?: number;
  readonly gitSha?: string;
  readonly [field: string]: unknown;
}

export interface JsonlReadResult {
  records: ReadRecord[];
  /** Lines that were not a valid record, plus records with `schema` above the supported version. */
  skipped: number;
  /** True when the file does not exist or cannot be read. */
  missing: boolean;
}

function isRecord(value: unknown): value is ReadRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.schema === "number" &&
    Number.isFinite(v.schema) &&
    typeof v.kind === "string" &&
    typeof v.ts === "string"
  );
}

/** Parse JSONL text. Never throws. Skips malformed lines and records with `schema` > 1. */
export function parseTelemetryJsonl(text: string): { records: ReadRecord[]; skipped: number } {
  const records: ReadRecord[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isRecord(parsed) || parsed.schema > TELEMETRY_SCHEMA_VERSION) {
      skipped += 1;
      continue;
    }
    records.push(parsed);
  }
  return { records, skipped };
}

/** Read one JSONL stream file. Never throws; a missing or unreadable file gives `missing: true`. */
export async function readTelemetryJsonl(path: string): Promise<JsonlReadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { records: [], skipped: 0, missing: true };
  }
  return { ...parseTelemetryJsonl(text), missing: false };
}

/** Read and parse a JSON file. Never throws; returns `null` on any error. */
export async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** A finite number, else 0. */
export function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A non-empty string, else `null`. */
export function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
