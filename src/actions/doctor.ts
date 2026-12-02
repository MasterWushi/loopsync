import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { resolveRoles, type ResolveRolesResult } from "../config/roles.js";
import { CLAUDE_ENV_STRIP } from "../harnesses/claude.js";
import { CODEX_ENV_STRIP } from "../harnesses/codex.js";
import { buildSpawnEnv } from "../harnesses/launch.js";
import { PI_CACHE_EXTENSION, piAgentDir, resolvePiCacheExtension } from "../harnesses/pi.js";
import {
  DEFAULT_INT_GRACE_MS,
  DEFAULT_TERM_GRACE_MS,
  defaultStopSteps,
  signalGroup,
  spawnInGroup,
  stopProcessGroup,
  usesProcessGroups,
} from "../harnesses/process-group.js";
import type { HarnessCommand } from "../harnesses/types.js";
import { runPreflight, type PreflightOauthResult } from "../roster/preflight.js";

export const doctorVerdicts = ["pass", "fail", "blocked", "skipped", "error"] as const;
export type DoctorVerdict = (typeof doctorVerdicts)[number];

export interface DoctorCheck {
  id: string;
  verdict: DoctorVerdict;
  detail: string;
}

export interface DoctorResult {
  /** False when any check is `fail` or `error`. */
  ok: boolean;
  offline: boolean;
  checks: DoctorCheck[];
}

export const doctorInputSchema = z
  .object({
    /** Skip the checks that spawn a harness CLI. */
    offline: z.boolean().optional(),
  })
  .strict();

export type DoctorInput = z.infer<typeof doctorInputSchema>;

export interface DoctorOptions {
  /** Max wait for a spawned CLI before the check is an error. Default 20 s. */
  timeoutMs?: number;
  /** Wait after SIGINT before SIGTERM. Default 3 s. */
  killGraceMs?: number;
  /** Wait after SIGTERM before SIGKILL (codex probe). Default 5 s. */
  termGraceMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_KILL_GRACE_MS = DEFAULT_INT_GRACE_MS;
const CLAUDE_PROBE_ARGS = ["-p", "ok", "--output-format", "stream-json", "--verbose", "--max-turns", "1"];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve a binary like a shell would (path with a slash, else search PATH). Undefined when missing. */
export async function findExecutable(
  cmd: string,
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd()
): Promise<string | undefined> {
  const isExecutable = async (path: string) => {
    try {
      await access(path, constants.X_OK);
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.includes("/") || isAbsolute(cmd)) {
    const path = resolve(cwd, cmd);
    return (await isExecutable(path)) ? path : undefined;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const path = join(dir, cmd);
    if (await isExecutable(path)) return path;
  }
  return undefined;
}

type ClaudeProbe =
  | { kind: "init"; apiKeySource: unknown }
  | { kind: "exited"; code: number | null }
  | { kind: "timeout" }
  | { kind: "spawn-error"; message: string };

/**
 * Spawn claude, read stdout until the stream-json `system`/`init` line, then stop the child
 * (SIGINT, then SIGTERM after the grace period). Resolves after the child exits.
 */
function probeClaude(
  command: HarnessCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  killGraceMs: number
): Promise<ClaudeProbe> {
  return new Promise((resolvePromise) => {
    const child = spawn(command.cmd, command.args, {
      env: buildSpawnEnv(command, env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let outcome: ClaudeProbe | undefined;
    let buffer = "";
    let termTimer: NodeJS.Timeout | undefined;
    let exited = false;

    const stop = () => {
      if (exited) return;
      child.kill("SIGINT");
      termTimer = setTimeout(() => {
        if (!exited) child.kill("SIGTERM");
      }, killGraceMs);
      termTimer.unref?.();
    };

    const timer = setTimeout(() => {
      outcome ??= { kind: "timeout" };
      stop();
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (outcome) return;
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && !outcome) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.startsWith("{")) continue;
        try {
          const record = JSON.parse(line) as Record<string, unknown>;
          if (record.type === "system" && record.subtype === "init") {
            outcome = { kind: "init", apiKeySource: record.apiKeySource };
            stop();
          }
        } catch {
          // Not JSON: keep reading.
        }
      }
    });
    child.stderr?.resume();

    child.on("error", (error) => {
      outcome ??= { kind: "spawn-error", message: errorMessage(error) };
    });
    let exitCode: number | null = null;
    const finish = () => {
      clearTimeout(timer);
      if (termTimer) clearTimeout(termTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise(outcome ?? { kind: "exited", code: exitCode });
    };
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      if (outcome) {
        // A grandchild may still hold the pipes open; do not wait for `close`.
        finish();
        return;
      }
      // Let buffered stdout drain, but do not wait forever on a pipe a grandchild holds.
      setTimeout(finish, 1_000).unref?.();
    });
    // `close` fires after stdout drains, and also when the spawn itself fails (no `exit`).
    child.on("close", () => {
      exited = true;
      finish();
    });
  });
}

async function checkClaude(env: NodeJS.ProcessEnv, offline: boolean, options: DoctorOptions): Promise<DoctorCheck> {
  const id = "claude-oauth";
  if (offline) return { id, verdict: "skipped", detail: "Offline: claude was not spawned." };
  const cmd = env.LOOPSYNC_CLAUDE_BIN || "claude";
  const bin = await findExecutable(cmd, env);
  if (bin === undefined) return { id, verdict: "skipped", detail: `Binary not found: ${cmd}` };
  const probe = await probeClaude(
    { cmd: bin, args: CLAUDE_PROBE_ARGS, envStrip: [...CLAUDE_ENV_STRIP] },
    env,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  );
  switch (probe.kind) {
    case "init":
      if (probe.apiKeySource === "none") {
        return { id, verdict: "pass", detail: 'apiKeySource is "none": claude uses OAuth.' };
      }
      if (probe.apiKeySource === undefined) {
        return { id, verdict: "blocked", detail: "The init line has no apiKeySource field; OAuth is not proven." };
      }
      return {
        id,
        verdict: "fail",
        detail: `apiKeySource is ${JSON.stringify(probe.apiKeySource)}: claude uses an API key, not OAuth.`,
      };
    case "timeout":
      return { id, verdict: "error", detail: `No system init line within ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms.` };
    case "spawn-error":
      return { id, verdict: "error", detail: `Failed to spawn ${bin}: ${probe.message}` };
    case "exited":
      return { id, verdict: "error", detail: `claude exited (code ${String(probe.code)}) before a system init line.` };
  }
}

/**
 * Run a command to completion with a timeout. Output is stdout plus stderr. On timeout,
 * stop the process group: SIGINT, wait `killGraceMs`, SIGTERM, wait `termGraceMs`, SIGKILL.
 */
function runToCompletion(
  command: HarnessCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  killGraceMs: number,
  termGraceMs: number
): Promise<{ code: number | null; output: string; timedOut: boolean; error?: string }> {
  return new Promise((resolvePromise) => {
    const child = spawnInGroup(command.cmd, command.args, {
      env: buildSpawnEnv(command, env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    let error: string | undefined;
    let stopping: Promise<void> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      stopping = stopProcessGroup(child, { steps: defaultStopSteps(killGraceMs, termGraceMs) });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (spawnError) => {
      error = errorMessage(spawnError);
    });
    child.on("close", async (code) => {
      clearTimeout(timer);
      if (stopping) await stopping;
      else if (usesProcessGroups && child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      resolvePromise({ code, output, timedOut, ...(error !== undefined ? { error } : {}) });
    });
  });
}

async function checkCodex(env: NodeJS.ProcessEnv, offline: boolean, options: DoctorOptions): Promise<DoctorCheck> {
  const id = "codex-oauth";
  if (offline) return { id, verdict: "skipped", detail: "Offline: codex was not spawned." };
  const cmd = env.LOOPSYNC_CODEX_BIN || "codex";
  const bin = await findExecutable(cmd, env);
  if (bin === undefined) return { id, verdict: "skipped", detail: `Binary not found: ${cmd}` };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const result = await runToCompletion(
    { cmd: bin, args: ["login", "status"], envStrip: [...CODEX_ENV_STRIP] },
    env,
    timeoutMs,
    options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    options.termGraceMs ?? DEFAULT_TERM_GRACE_MS
  );
  if (result.error !== undefined) {
    return { id, verdict: "error", detail: `Failed to spawn ${bin}: ${result.error}` };
  }
  if (result.timedOut) {
    return { id, verdict: "error", detail: `codex login status did not finish within ${timeoutMs} ms.` };
  }
  const summary = result.output.trim().split("\n")[0] ?? "";
  if (/chatgpt/i.test(result.output)) {
    return { id, verdict: "pass", detail: summary || "Logged in with ChatGPT." };
  }
  return {
    id,
    verdict: "fail",
    detail: `codex login status does not report a ChatGPT login: ${summary || `exit code ${String(result.code)}`}`,
  };
}

async function checkPi(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const id = "pi-cache-extension";
  const cmd = env.LOOPSYNC_PI_BIN || "pi";
  if ((await findExecutable(cmd, env)) === undefined) {
    return { id, verdict: "skipped", detail: `Binary not found: ${cmd}` };
  }
  const agentDir = piAgentDir(env);
  const extension = resolvePiCacheExtension(agentDir);
  if (extension !== undefined) {
    return { id, verdict: "pass", detail: `Found ${extension}` };
  }
  return {
    id,
    verdict: "fail",
    detail: `No ${PI_CACHE_EXTENSION} extension under ${join(agentDir, "extensions")}.`,
  };
}

/** `$HOME/.claude/settings.json` (HOME honored, so tests can point it at a temp dir). */
export function claudeUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME || homedir(), ".claude", "settings.json");
}

async function mtimeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Run every doctor check. Never writes any file. */
export async function runDoctor(
  input: DoctorInput,
  env: NodeJS.ProcessEnv = process.env,
  options: DoctorOptions = {}
): Promise<DoctorResult> {
  const offline = input.offline === true;
  const settingsPath = claudeUserSettingsPath(env);
  const before = await mtimeOf(settingsPath);

  const checks: DoctorCheck[] = [];
  // Reuse the OAuth probes below for the role preflight; never probe a second time.
  const oauthResults: Record<"claude" | "codex", PreflightOauthResult> = {
    claude: { verdict: "error", detail: "The claude OAuth probe did not complete." },
    codex: { verdict: "error", detail: "The codex OAuth probe did not complete." },
  };
  const harnessChecks: Array<["claude" | "codex" | "pi", () => Promise<DoctorCheck>]> = [
    ["claude", () => checkClaude(env, offline, options)],
    ["codex", () => checkCodex(env, offline, options)],
    ["pi", () => checkPi(env)],
  ];
  for (const [harness, check] of harnessChecks) {
    try {
      const result = await check();
      checks.push(result);
      if (harness !== "pi") oauthResults[harness] = { verdict: result.verdict, detail: result.detail };
    } catch (error) {
      checks.push({ id: "unknown", verdict: "error", detail: errorMessage(error) });
    }
  }

  // Role preflight: every resolved role's binary, OAuth source, model entry, and the
  // reviewer session rule. Resolution failures become one check instead.
  let resolved: ResolveRolesResult | undefined;
  try {
    resolved = await resolveRoles({ env });
  } catch (error) {
    checks.push({ id: "roles-resolve", verdict: "error", detail: errorMessage(error) });
  }
  if (resolved !== undefined) {
    try {
      checks.push(
        ...(await runPreflight(resolved.roles, resolved.catalog, {
          findBinary: (cmd) => findExecutable(cmd, env),
          oauth: async (harness) => oauthResults[harness],
        }))
      );
    } catch (error) {
      checks.push({ id: "roles-preflight", verdict: "error", detail: errorMessage(error) });
    }
  }

  const after = await mtimeOf(settingsPath);
  const settingsId = "claude-settings-unchanged";
  if (before === undefined && after === undefined) {
    checks.push({ id: settingsId, verdict: "skipped", detail: `${settingsPath} does not exist.` });
  } else if (before === after) {
    checks.push({ id: settingsId, verdict: "pass", detail: `${settingsPath} mtime is unchanged.` });
  } else {
    checks.push({ id: settingsId, verdict: "fail", detail: `${settingsPath} changed during the doctor run.` });
  }

  return {
    ok: checks.every((check) => check.verdict !== "fail" && check.verdict !== "error"),
    offline,
    checks,
  };
}

export const doctorAction = defineAction({
  name: "doctor",
  description:
    "Check harness OAuth (claude, codex), the Pi cache extension, resolved role preflight (binaries, OAuth, models, reviewer session), and that ~/.claude/settings.json is untouched (--offline skips spawns).",
  inputSchema: doctorInputSchema,
  handler: async (input) => runDoctor(input),
});
