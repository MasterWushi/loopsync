import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactWorkerOutput } from "../harnesses/launch.js";
import { emitEvent, emitRedaction } from "./index.js";
import { telemetryDirectory } from "./paths.js";
import { appendTelemetry, type TelemetryContext } from "./writer.js";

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
 * Directories a transcript may live in: `$CLAUDE_CONFIG_DIR/projects` (when set) and
 * `~/.claude/projects`.
 */
export function claudeProjectsRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) roots.push(resolve(configDir, "projects"));
  roots.push(join(homedir(), ".claude", "projects"));
  return roots;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Real path of each root that exists; a missing root allows nothing. */
async function realRoots(roots: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await realpath(root));
    } catch {
      // Missing root.
    }
  }
  return resolved;
}

export interface CopyTranscriptsOptions {
  /** Allowed transcript directories. Default: `claudeProjectsRoots()`. */
  readonly allowedRoots?: readonly string[];
  /**
   * Worker env. Its known secret values (the telemetry token, the full OTLP headers value)
   * are replaced before the copy is written, as for worker stdout.
   */
  readonly env?: Record<string, string>;
}

/**
 * Copy each transcript, redacted, to `.loopsync/telemetry/<runId>/transcripts/`. A file that
 * cannot be read writes a `transcript.missing` event. A file whose real path is not inside an
 * allowed root (the Claude projects directories) writes a `transcript.rejected` event and is
 * skipped. Each copy is redacted with `redactWorkerOutput` and `options.env`. Never throws. Returns the copied paths.
 */
export async function copyTranscripts(
  ctx: TelemetryContext,
  transcripts: readonly TranscriptSource[],
  options: CopyTranscriptsOptions = {}
): Promise<string[]> {
  if (ctx.enabled === false || ctx.taskId === undefined || ctx.attempt === undefined) return [];
  const roots = await realRoots(options.allowedRoots ?? claudeProjectsRoots());
  const copied: string[] = [];
  for (const transcript of transcripts) {
    try {
      let text: string;
      try {
        const real = await realpath(transcript.path);
        if (!roots.some((root) => isInside(root, real))) {
          await appendTelemetry(ctx, "events", "transcript.rejected", {
            source: transcript.source,
            sessionId: transcript.sessionId ?? null,
            path: transcript.path,
            reason: "outside Claude projects directory",
          });
          continue;
        }
        text = await readFile(real, "utf8");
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
      const { text: redacted, count } = redactWorkerOutput(text, options.env);
      await writeFile(target, redacted, { encoding: "utf8", mode: 0o600 });
      await emitRedaction(ctx, "telemetry.transcript", count);
      copied.push(target);
    } catch {
      // Telemetry never fails an attempt.
    }
  }
  return copied;
}
