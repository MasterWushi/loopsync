import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve as resolvePath, sep } from "node:path";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  type LoopsyncConfig,
  type Tier1Check,
} from "../adapters/detector.js";
import { redactSecretsCounted } from "../guards/circuit-breaker.js";
import { signalGroup, trackGroup, untrackGroup, usesProcessGroups } from "../harnesses/process-group.js";
import type { FreeMemReader } from "../scheduler/ram.js";
import { acquireTestLock, type AcquireLockOptions } from "../state/lock.js";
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
  /** One entry per run of the check, in order (reruns of a failed check included). */
  attempts?: CheckAttempt[];
  /** True when a failed run was followed by a passing rerun. */
  flaky?: boolean;
  /** "quick" when the check's `quick` command ran; "full" when `cmd` ran. Absent means full. */
  mode?: "quick" | "full";
  /** Number of changed files passed to the quick command. */
  changedFileCount?: number;
  /** Why the full `cmd` ran (for example "no-quick", "deleted-file", "mode-full"). */
  fullReason?: string;
}

export interface CheckAttempt {
  exitCode: number;
  passed: boolean;
  durationMs: number;
  failureHash?: string;
  /** Redacted, ANSI-free log of this run (the first failure of a flaky pass stays referenced). */
  fullLogPath: string;
  /** The run hit `timeoutSec`; a timed-out run is never rerun. */
  timedOut?: boolean;
}

// ANSI CSI / OSC / single-character escape sequences (same coverage as the ansi-regex package).
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?(?:\u0007|\u001B\|\u009C))|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/** Removes ANSI escape sequences (colors, cursor moves, hyperlinks) from captured output. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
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
  /**
   * Reruns of a failed, non-timed-out run before the check counts as failed
   * (`verification.tier1Retries`). `check.retries` overrides it. Default 0.
   */
  retries?: number;
  /** Free-memory reader for the test_lock decision. Defaults to `os.freemem()`. */
  freeMem?: FreeMemReader;
  /** The check takes the test lock only when free RAM is below this value. Default 3.0 GB. */
  testLockThresholdBytes?: number;
  /**
   * Repo root that holds `.loopsync/locks/test.lock`. Defaults to the main checkout when `cwd`
   * is a loopsync worktree (`<root>/.loopsync/worktrees/<id>`), else `cwd`.
   */
  lockRoot?: string;
  /** Wait and stale-lock options for the test lock. */
  testLock?: AcquireLockOptions;
}

/** The repo root that owns `cwd`: strips a trailing `.loopsync/worktrees/<id>` path. */
export function defaultLockRoot(cwd: string): string {
  const resolved = resolvePath(cwd);
  const marker = `${sep}.loopsync${sep}worktrees${sep}`;
  const index = resolved.lastIndexOf(marker);
  return index > 0 ? resolved.slice(0, index) : resolved;
}

interface SingleRun {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** ANSI-free, redacted output. */
  redacted: string;
  /** ANSI-free, unredacted output; used only for the failure hash. */
  clean: string;
  fullLogPath: string;
}

export async function runTier1Check(
  check: Tier1Check,
  cwd: string,
  logDir: string,
  maxChars = 4000,
  options: RunTier1CheckOptions = {}
): Promise<CommandResult> {
  await mkdir(logDir, { recursive: true });
  // Under memory pressure, Tier 1 checks run one at a time across loopsync processes.
  const lock = await acquireTestLock(options.lockRoot ?? defaultLockRoot(cwd), {
    ...options.testLock,
    ...(options.freeMem ? { freeMem: options.freeMem } : {}),
    ...(options.testLockThresholdBytes !== undefined ? { thresholdBytes: options.testLockThresholdBytes } : {}),
  });
  try {
    return await runChecked(check, cwd, logDir, maxChars, options);
  } finally {
    await lock?.release();
  }
}

async function runChecked(
  check: Tier1Check,
  cwd: string,
  logDir: string,
  maxChars: number,
  options: RunTier1CheckOptions
): Promise<CommandResult> {
  const retries = Math.max(0, check.retries ?? options.retries ?? 0);
  const stamp = Date.now();
  const attempts: CheckAttempt[] = [];
  let run: SingleRun;
  let totalMs = 0;
  for (let n = 1; ; n++) {
    const fullLogPath = join(logDir, n === 1 ? `${check.id}-${stamp}.log` : `${check.id}-${stamp}-a${n}.log`);
    run = await runOnce(check, cwd, fullLogPath, options);
    totalMs += run.durationMs;
    const passed = run.exitCode === 0;
    attempts.push({
      exitCode: run.exitCode,
      passed,
      durationMs: run.durationMs,
      ...(passed ? {} : { failureHash: hashFailure(run.clean, cwd) }),
      fullLogPath: run.fullLogPath,
      ...(run.timedOut ? { timedOut: true } : {}),
    });
    if (passed || run.timedOut || n > retries) break;
  }

  const last = attempts[attempts.length - 1]!;
  const passed = last.passed;
  const flaky = passed && attempts.some((a) => !a.passed);
  let truncated: boolean;
  let excerpt: string;
  if (passed) {
    ({ truncated, excerpt } = truncateLoudly(run.redacted, run.fullLogPath, maxChars));
  } else {
    const extracted = await extractFailures({
      raw: run.redacted,
      fullLogPath: run.fullLogPath,
      maxChars,
      config: options.config?.verification.extractor ?? DEFAULT_LOOPSYNC_CONFIG.verification.extractor,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    truncated = extracted.truncated;
    excerpt = extracted.excerpt;
  }

  return {
    id: check.id,
    cmd: check.cmd,
    exitCode: run.exitCode,
    passed,
    durationMs: totalMs,
    truncated,
    excerpt,
    fullLogPath: run.fullLogPath,
    failureHash: last.failureHash,
    passedWithBaseline: false,
    attempts,
    flaky,
  };
}

function runOnce(
  check: Tier1Check,
  cwd: string,
  fullLogPath: string,
  options: RunTier1CheckOptions
): Promise<SingleRun> {
  const start = Date.now();

  return new Promise((resolve) => {
    // Non-interactive by default: CI=true turns off watch modes and prompts, and an
    // ignored stdin (EOF at once) means nothing can block on TTY input. NO_COLOR and
    // FORCE_COLOR=0 ask tools for plain output; check.env can override all three.
    const child = spawn(check.cmd, {
      cwd,
      shell: true,
      env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0", ...check.env },
      stdio: ["ignore", "pipe", "pipe"],
      // On POSIX the check gets its own process group, so loopsync can kill the shell and
      // every descendant (npm -> vitest -> fork workers) together.
      detached: usesProcessGroups,
    });
    const chunks: string[] = [];
    const groupPid = usesProcessGroups ? child.pid : undefined;
    if (groupPid !== undefined) trackGroup(groupPid);

    const kill = (signal: NodeJS.Signals) => {
      if (groupPid !== undefined) signalGroup(groupPid, signal);
      else child.kill(signal);
    };

    let graceTimer: NodeJS.Timeout | undefined;
    let exited = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (exited) return;
      timedOut = true;
      kill("SIGTERM");
      graceTimer = setTimeout(() => {
        if (!exited) kill("SIGKILL");
      }, 500);
    }, check.timeoutSec * 1000);

    // When the shell exits, no descendant may survive it. Killing the group also closes
    // pipes that a background descendant still holds open, so "close" can fire.
    // Stop the timers so no later signal can reach a reused process group id.
    child.on("exit", () => {
      exited = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (groupPid !== undefined) signalGroup(groupPid, "SIGKILL");
    });

    child.stdout.on("data", (d) => chunks.push(d.toString()));
    child.stderr.on("data", (d) => chunks.push(d.toString()));

    child.on("close", async (code) => {
      clearTimeout(timer);
      if (groupPid !== undefined) clearTimeout(graceTimer);
      if (groupPid !== undefined) {
        signalGroup(groupPid, "SIGKILL");
        untrackGroup(groupPid);
      }
      // Strip ANSI first: redaction, the log, excerpts, and the failure hash all see plain text.
      const clean = stripAnsi(chunks.join(""));
      const { text: redacted, count: redactions } = redactSecretsCounted(clean);
      await writeFile(fullLogPath, redacted, "utf8");
      try {
        options.onRedaction?.(redactions);
      } catch {
        // A telemetry callback never changes the check result.
      }

      resolve({
        exitCode: code ?? 1,
        timedOut,
        durationMs: Date.now() - start,
        redacted,
        clean,
        fullLogPath,
      });
    });
  });
}
