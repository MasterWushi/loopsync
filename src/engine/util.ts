import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOutput } from "../git/drift.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import type { HarnessName } from "../harnesses/index.js";
import type { HarnessCommand, HarnessResult } from "../harnesses/types.js";
import { buildClaudeTelemetryEnv, writeClaudeTelemetrySettings } from "../telemetry/claude-config.js";
import { parseClaudeStream } from "../telemetry/claude-stream.js";
import {
  appendTelemetry,
  emitEvent,
  telemetryDirectory,
  type TelemetryContext,
} from "../telemetry/index.js";
import { copyTranscripts } from "../telemetry/transcripts.js";
import type { AttemptIdentity, ClaudeWorkerTelemetry, WaveDeps } from "./types.js";

/** Role fields shared by `attempt.start`, `attempt.end`, and `attempt.metrics`. */
export function attemptRoleFields(identity: AttemptIdentity): Record<string, string> {
  return {
    role: "builder",
    harness: identity.harness,
    model: identity.model,
    ...(identity.provider === undefined ? {} : { provider: identity.provider }),
  };
}

/** Use the same identity on every event when the launch options already carry the model. */
export function attemptIdentity(options: {
  harness: HarnessName;
  model: string;
  provider?: string;
}): AttemptIdentity {
  return {
    harness: options.harness,
    model: options.model,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
  };
}

/** `<runDir>/telemetry/<taskId>-a<attempt>.settings.json`: the per-attempt hooks settings file. */
export function claudeTelemetrySettingsPath(runDir: string, taskId: string, attempt: number): string {
  return join(runDir, "telemetry", `${taskId}-a${attempt}.settings.json`);
}

/** Write the hooks settings and build the OTLP env for one Claude attempt. Never throws. */
export async function prepareClaudeTelemetry(
  telemetry: ClaudeWorkerTelemetry,
  ctx: TelemetryContext,
  taskId: string
): Promise<{ telemetryEnv?: Record<string, string>; telemetrySettingsPath?: string }> {
  const { receiver } = telemetry;
  if (!receiver) {
    return {};
  }
  const attempt = ctx.attempt ?? 1;
  const settingsPath = claudeTelemetrySettingsPath(telemetry.runDir, taskId, attempt);
  try {
    await writeClaudeTelemetrySettings(settingsPath, { baseUrl: receiver.url, taskId, attempt });
  } catch (error) {
    await emitEvent(ctx, "telemetry.degraded", {
      reason: "settings_write_failed",
      error: errorMessage(error),
    });
    return {};
  }
  return {
    telemetrySettingsPath: settingsPath,
    telemetryEnv: buildClaudeTelemetryEnv({
      endpoint: receiver.url,
      token: receiver.token,
      runId: ctx.runId,
      taskId,
      attempt,
      wave: ctx.wave ?? 0,
      content: telemetry.content,
    }),
  };
}

/**
 * After a Claude attempt: save redacted stdout under `raw/`, write `attempt.metrics`, and with
 * `telemetry.content` copy the transcripts the hooks reported. Never throws.
 */
export async function recordClaudeAttempt(
  telemetry: ClaudeWorkerTelemetry,
  ctx: TelemetryContext,
  taskId: string,
  result: HarnessResult,
  identity: AttemptIdentity,
  workerEnv?: Record<string, string>
): Promise<void> {
  if (ctx.enabled === false) {
    return;
  }
  const attempt = ctx.attempt ?? 1;
  const stdout = result.stdout ?? "";
  try {
    const rawDir = join(telemetryDirectory(ctx.repoRoot, ctx.runId), "raw");
    await mkdir(rawDir, { recursive: true });
    await writeFile(
      join(rawDir, `w${ctx.wave ?? 0}-${taskId}-a${attempt}.stream.jsonl`),
      stdout,
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // Telemetry never fails an attempt.
  }
  try {
    await appendTelemetry(
      ctx,
      "attempts",
      "attempt.metrics",
      {
        ...parseClaudeStream(stdout, { content: telemetry.content }),
        ...attemptRoleFields(identity),
      }
    );
    const { receiver } = telemetry;
    if (receiver) {
      // Hooks may still be in flight when the worker exits.
      await receiver.flush();
      if (telemetry.content) {
        await copyTranscripts(ctx, receiver.transcripts(taskId, attempt), {
          ...(workerEnv ? { env: workerEnv } : {}),
        });
      }
    }
  } catch {
    // Telemetry never fails an attempt.
  }
}

export const DEFAULT_WAVE_DEPS: WaveDeps = {
  staggerMs: 5000,
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** git errors carry stdout/stderr on the thrown object; keep the useful part. */
export function commandOutput(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    if (typeof record.stderr === "string" && record.stderr.trim()) {
      return record.stderr.trim();
    }
    if (typeof record.stdout === "string" && record.stdout.trim()) {
      return record.stdout.trim();
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
  }
  return errorMessage(error);
}

export function splitLines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Paths from `git status --porcelain`. The first three columns are the status and a space,
 * so do not trim before `slice(3)`. For `R  old -> new`, keep the destination.
 */
export function porcelainPaths(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const entry = line.slice(3);
    const arrow = entry.lastIndexOf(" -> ");
    paths.push(arrow >= 0 ? entry.slice(arrow + 4) : entry);
  }
  return paths;
}

export async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

export function tail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(trimmed.length - maxChars);
}

export function assertSafeTaskId(taskId: string): void {
  if (!taskId || taskId === "." || taskId === ".." || !/^[A-Za-z0-9._-]+$/.test(taskId)) {
    throw new Error(
      `Task id must match [A-Za-z0-9._-]+ to name a worktree and branch (got ${JSON.stringify(taskId)})`
    );
  }
}

/** `-c user.*` fallback args when the repo has no committer identity configured. */
export async function gitIdentityArgs(cwd: string): Promise<string[]> {
  let hasIdentity = true;
  try {
    hasIdentity = (await gitOutput(cwd, ["config", "user.email"])).trim().length > 0;
  } catch {
    hasIdentity = false;
  }
  return hasIdentity ? [] : ["-c", "user.name=loopsync", "-c", "user.email=loopsync@localhost"];
}

/** Per-worker MCP config directory; the task id is reduced to a safe single path segment. */
export function workerMcpConfigDir(mcpConfigDir: string, taskId: string): string {
  return join(mcpConfigDir, taskId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_"));
}

/**
 * `wave --dry-run` can print or copy the plan. Keep env names visible for debugging but hide
 * their values, and pass argv through the secret redactor (prompts and Codex inline env can
 * otherwise carry credentials).
 */
export function redactPlannedCommand(command: HarnessCommand): HarnessCommand {
  return {
    cmd: command.cmd,
    args: command.args.map((arg) => redactSecrets(arg)),
    ...(command.env
      ? {
          env: Object.fromEntries(
            Object.keys(command.env).map((name) => [name, "<redacted>"])
          ),
        }
      : {}),
  };
}

export function workerTimeoutSec(deadline: number, maxTaskSec: number): number {
  const remainingSec = Math.floor((deadline - Date.now()) / 1000);
  if (!Number.isFinite(remainingSec)) {
    return maxTaskSec;
  }
  return Math.max(1, Math.min(maxTaskSec, remainingSec));
}
