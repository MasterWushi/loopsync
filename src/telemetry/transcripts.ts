import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { emitEvent, emitRedaction } from "./index.js";
import { telemetryDirectory } from "./paths.js";
import type { TelemetryContext } from "./writer.js";

/** A transcript path that a Claude Code hook reported (see `TelemetryReceiver.transcripts`). */
export interface TranscriptSource {
  readonly sessionId?: string;
  readonly path: string;
  readonly source: "transcript_path" | "agent_transcript_path";
}

/** Reduce a value to one safe file-name segment. */
function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return cleaned || "unknown";
}

export function transcriptsDirectory(repoRoot: string, runId: string): string {
  return join(telemetryDirectory(repoRoot, runId), "transcripts");
}

/**
 * File name for one copied transcript: `<taskId>-a<attempt>-<sessionId>.jsonl`. A subagent
 * transcript shares the parent session id, so its file adds the transcript file's own name.
 */
export function transcriptFileName(
  taskId: string,
  attempt: number,
  transcript: TranscriptSource
): string {
  const session = safeSegment(transcript.sessionId ?? "unknown");
  const suffix =
    transcript.source === "agent_transcript_path"
      ? `-${safeSegment(basename(transcript.path).replace(/\.jsonl$/, ""))}`
      : "";
  return `${safeSegment(taskId)}-a${attempt}-${session}${suffix}.jsonl`;
}

/**
 * Copy each transcript, redacted, to `.loopsync/telemetry/<runId>/transcripts/`. A file that
 * cannot be read writes a `transcript.missing` event. Never throws. Returns the copied paths.
 */
export async function copyTranscripts(
  ctx: TelemetryContext,
  transcripts: readonly TranscriptSource[]
): Promise<string[]> {
  if (ctx.enabled === false || ctx.taskId === undefined || ctx.attempt === undefined) return [];
  const copied: string[] = [];
  for (const transcript of transcripts) {
    try {
      let text: string;
      try {
        text = await readFile(transcript.path, "utf8");
      } catch (error) {
        await emitEvent(ctx, "transcript.missing", {
          source: transcript.source,
          sessionId: transcript.sessionId ?? null,
          path: transcript.path,
          code: (error as NodeJS.ErrnoException).code ?? null,
        });
        continue;
      }
      const directory = transcriptsDirectory(ctx.repoRoot, ctx.runId);
      await mkdir(directory, { recursive: true });
      const target = join(directory, transcriptFileName(ctx.taskId, ctx.attempt, transcript));
      const { text: redacted, count } = redactSecretsCounted(text);
      await writeFile(target, redacted, { encoding: "utf8", mode: 0o600 });
      await emitRedaction(ctx, "telemetry.transcript", count);
      copied.push(target);
    } catch {
      // Telemetry never fails an attempt.
    }
  }
  return copied;
}
