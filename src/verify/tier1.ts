import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  type LoopsyncConfig,
  type Tier1Check,
} from "../adapters/detector.js";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { extractFailures } from "./extractor.js";

export interface CommandResult {
  id: string;
  cmd: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  truncated: boolean;
  excerpt: string;
  fullLogPath: string;
  failureHash?: string;
  /** Failed, but every failure signature was already failing in the baseline. */
  passedWithBaseline: boolean;
}

export function truncateLoudly(raw: string, fullLogPath: string, maxChars = 4000) {
  if (raw.length <= maxChars) {
    return { truncated: false, excerpt: raw };
  }
  const headSize = Math.floor(maxChars * 0.4);
  const tailSize = maxChars - headSize;
  const omittedChars = raw.length - maxChars;
  const omittedLines = raw.slice(headSize, raw.length - tailSize).split("\n").length;

  const excerpt = [
    raw.slice(0, headSize),
    `\n\n[... TRUNCATED ${omittedLines} lines / ${omittedChars} chars; full log saved to ${fullLogPath} ...]\n\n`,
    raw.slice(raw.length - tailSize),
  ].join("");

  return { truncated: true, excerpt };
}

function hashFailure(raw: string, cwd: string): string {
  const normalized = raw
    .replaceAll(cwd, "<WORKTREE>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.\dZ]*\b/g, "<TS>")
    .replace(/\b\d+ms\b/g, "<MS>")
    .trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export interface RunTier1CheckOptions {
  /** When set, failed checks use `verification.extractor` for a compact excerpt. */
  config?: LoopsyncConfig;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Called with the number of secrets replaced in the spilled log. */
  onRedaction?: (count: number) => void;
}

export async function runTier1Check(
  check: Tier1Check,
  cwd: string,
  logDir: string,
  maxChars = 4000,
  options: RunTier1CheckOptions = {}
): Promise<CommandResult> {
  await mkdir(logDir, { recursive: true });
  const fullLogPath = join(logDir, `${check.id}-${Date.now()}.log`);
  const start = Date.now();

  return new Promise((resolve) => {
    // Non-interactive by default: CI=true turns off watch modes and prompts, and an
    // ignored stdin (EOF at once) means nothing can block on TTY input.
    const child = spawn(check.cmd, {
      cwd,
      shell: true,
      env: { ...process.env, CI: "true", ...check.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 500);
    }, check.timeoutSec * 1000);

    child.stdout.on("data", (d) => chunks.push(d.toString()));
    child.stderr.on("data", (d) => chunks.push(d.toString()));

    child.on("close", async (code) => {
      clearTimeout(timer);
      const raw = chunks.join("");
      const { text: redacted, count: redactions } = redactSecretsCounted(raw);
      await writeFile(fullLogPath, redacted, "utf8");
      try {
        options.onRedaction?.(redactions);
      } catch {
        // A telemetry callback never changes the check result.
      }

      const exitCode = code ?? 1;
      const passed = exitCode === 0;
      let truncated: boolean;
      let excerpt: string;
      if (passed) {
        ({ truncated, excerpt } = truncateLoudly(redacted, fullLogPath, maxChars));
      } else {
        const extracted = await extractFailures({
          raw: redacted,
          fullLogPath,
          maxChars,
          config:
            options.config?.verification.extractor ??
            DEFAULT_LOOPSYNC_CONFIG.verification.extractor,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.env ? { env: options.env } : {}),
        });
        truncated = extracted.truncated;
        excerpt = extracted.excerpt;
      }

      resolve({
        id: check.id,
        cmd: check.cmd,
        exitCode,
        passed,
        durationMs: Date.now() - start,
        truncated,
        excerpt,
        fullLogPath,
        failureHash: passed ? undefined : hashFailure(raw, cwd),
        passedWithBaseline: false,
      });
    });
  });
}
