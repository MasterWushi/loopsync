import { join } from "node:path";

/** Streams written under `.loopsync/telemetry/<runId>/`. */
export type TelemetryStream = "events" | "outcomes" | "attempts" | "otel" | "hooks";

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function assertSafeRunId(runId: string): string {
  if (!runId || runId === "." || runId === ".." || !SAFE_SEGMENT.test(runId)) {
    throw new Error(`runId must match [A-Za-z0-9._-]+ (got ${JSON.stringify(runId)})`);
  }
  return runId;
}

/**
 * Root of all telemetry. It is separate from `.loopsync/runs/` so `clean` can remove a run
 * directory and keep its telemetry.
 */
export function telemetryRoot(repoRoot: string): string {
  return join(repoRoot, ".loopsync", "telemetry");
}

/** Per-repo random salt (32 bytes, mode 0600) for hashing identity attributes. */
export function telemetryIdentitySaltPath(repoRoot: string): string {
  return join(telemetryRoot(repoRoot), "identity-salt");
}

export function telemetryDirectory(repoRoot: string, runId: string): string {
  return join(telemetryRoot(repoRoot), assertSafeRunId(runId));
}

export function telemetryStreamPath(
  repoRoot: string,
  runId: string,
  stream: TelemetryStream
): string {
  return join(telemetryDirectory(repoRoot, runId), `${stream}.jsonl`);
}

/** Destination for copies of run state taken before `clean` or `land`. */
export function telemetrySnapshotDirectory(repoRoot: string, runId: string): string {
  return join(telemetryDirectory(repoRoot, runId), "snapshot");
}
