import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { TELEMETRY_TOKEN_ENV } from "../telemetry/claude-config.js";
import { truncateLoudly } from "../verify/tier1.js";
import {
  defaultStopSteps,
  signalGroup,
  spawnInGroup,
  stopProcessGroup,
  usesProcessGroups,
} from "./process-group.js";
import type { HarnessCommand, HarnessLaunchOptions, HarnessResult } from "./types.js";

const DEFAULT_EXCERPT_CHARS = 4000;

/**
 * Worker env values loopsync knows are secret, with their redaction markers. The full OTLP
 * headers value goes first because it contains the token.
 */
const KNOWN_SECRET_ENV: ReadonlyArray<readonly [string, string]> = [
  ["OTEL_EXPORTER_OTLP_HEADERS", "[REDACTED:otlp-headers]"],
  [TELEMETRY_TOKEN_ENV, "[REDACTED:telemetry-token]"],
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Replace the known secret values from `env` (the telemetry token, OTLP headers), then apply `redactSecrets`. */
export function redactWorkerOutput(
  text: string,
  env: Record<string, string> | undefined
): { text: string; count: number } {
  let out = text;
  let known = 0;
  for (const [key, marker] of KNOWN_SECRET_ENV) {
    const value = env?.[key];
    if (!value) continue;
    const parts = out.split(value);
    known += parts.length - 1;
    out = parts.join(marker);
  }
  const redacted = redactSecretsCounted(out);
  return { text: redacted.text, count: redacted.count + known };
}

/** Spawn env: parent env, then `command.env`, then the worker marker, minus `command.envStrip`. */
export function buildSpawnEnv(
  command: HarnessCommand,
  parent: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  // Worker sessions never run an update of their own.
  const env: NodeJS.ProcessEnv = { ...parent, ...command.env, LOOPSYNC_WORKER: "1" };
  for (const key of command.envStrip ?? []) {
    delete env[key];
  }
  return env;
}

/** Grace delays for the stop sequence (tests use short values). */
export interface LaunchStopOptions {
  /** Wait after SIGINT before SIGTERM. Default 3 s. */
  intGraceMs?: number;
  /** Wait after SIGTERM before SIGKILL. Default 5 s. */
  termGraceMs?: number;
}

/**
 * Spawn a harness with an argv array (never a shell) in its own process group, enforce
 * the timeout and AbortSignal with the group stop sequence (SIGINT, SIGTERM, SIGKILL),
 * spill redacted output to `logPath`, and return a loud excerpt.
 * Stdout is also kept on its own, redacted, in `HarnessResult.stdout`.
 */
export async function launchHarness(
  command: HarnessCommand,
  options: HarnessLaunchOptions,
  stopOptions: LaunchStopOptions = {}
): Promise<HarnessResult> {
  await mkdir(dirname(options.logPath), { recursive: true });
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.floor(options.timeoutSec * 1000));
  const steps = defaultStopSteps(stopOptions.intGraceMs, stopOptions.termGraceMs);

  return new Promise<HarnessResult>((resolve, reject) => {
    const child = spawnInGroup(command.cmd, command.args, {
      cwd: options.cwd,
      env: buildSpawnEnv(command),
      stdio: [command.stdin ?? "ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    const stdoutChunks: string[] = [];
    let timedOut = false;
    let settled = false;
    let stopping: Promise<void> | undefined;

    const stop = () => {
      stopping ??= stopProcessGroup(child, { steps });
    };

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);

    const onAbort = () => {
      stop();
    };
    if (options.signal?.aborted) {
      stop();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      chunks.push(text);
      stdoutChunks.push(text);
    });
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`Failed to launch ${command.cmd}: ${errorMessage(error)}`));
    });

    child.on("close", async (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // No descendant may outlive the worker: finish a running stop sequence, else
      // kill what is left of the group.
      if (stopping) {
        await stopping;
      } else if (usesProcessGroups && child.pid !== undefined) {
        signalGroup(child.pid, "SIGKILL");
      }
      const { text: redacted, count: redactions } = redactWorkerOutput(chunks.join(""), command.env);
      try {
        await writeFile(options.logPath, redacted, "utf8");
      } catch (error) {
        reject(error);
        return;
      }
      const { excerpt } = truncateLoudly(redacted, options.logPath, DEFAULT_EXCERPT_CHARS);
      resolve({
        exitCode: code ?? 1,
        durationMs: Date.now() - startedAt,
        timedOut,
        logPath: options.logPath,
        excerpt,
        redactions,
        stdout: redactWorkerOutput(stdoutChunks.join(""), command.env).text,
      });
    });
  });
}
