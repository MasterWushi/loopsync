import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { truncateLoudly } from "../verify/tier1.js";
import type { HarnessCommand, HarnessLaunchOptions, HarnessResult } from "./types.js";

const KILL_GRACE_MS = 2000;
const DEFAULT_EXCERPT_CHARS = 4000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Spawn a harness with an argv array (never a shell), enforce the timeout with
 * SIGTERM then SIGKILL, spill redacted output to `logPath`, and return a loud excerpt.
 * Stdout is also kept on its own, redacted, in `HarnessResult.stdout`.
 */
export async function launchHarness(
  command: HarnessCommand,
  options: HarnessLaunchOptions
): Promise<HarnessResult> {
  await mkdir(dirname(options.logPath), { recursive: true });
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.floor(options.timeoutSec * 1000));

  return new Promise<HarnessResult>((resolve, reject) => {
    const child = spawn(command.cmd, command.args, {
      cwd: options.cwd,
      // Worker sessions never run an update of their own.
      env: { ...process.env, ...command.env, LOOPSYNC_WORKER: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    const stdoutChunks: string[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, timeoutMs);

    const onAbort = () => {
      child.kill("SIGTERM");
    };
    if (options.signal?.aborted) {
      child.kill("SIGTERM");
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
      const { text: redacted, count: redactions } = redactSecretsCounted(chunks.join(""));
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
        stdout: redactSecretsCounted(stdoutChunks.join("")).text,
      });
    });
  });
}
