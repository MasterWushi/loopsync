import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Tier2Config } from "../adapters/detector.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { logsDir, runDirectory, type Tier2Receipt } from "../state/store.js";

export type Tier2Result = Tier2Receipt;

export interface Tier2RunResult extends Tier2Receipt {
  /** ARIA baselines written when `updateBaseline` is set. */
  baselinePaths?: string[];
}
export type RuntimeArtifact = Tier2Receipt["artifacts"][number];
export type Tier2Anomaly = Tier2Receipt["anomalies"][number];

export interface PlaywrightRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `playwrightCmd` with an argument array; never a shell. */
export type RunPlaywright = (
  binary: string,
  args: string[],
  options: { cwd: string }
) => Promise<PlaywrightRunResult>;

export interface Tier2Deps {
  spawn: typeof spawn;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  runPlaywright: RunPlaywright;
}

export interface RunTier2Params {
  repoRoot: string;
  runId: string;
  worktreePath: string;
  config: Tier2Config;
  /** Copy captured ARIA snapshots into `config.baselineDir` instead of diffing them. */
  updateBaseline?: boolean;
  deps?: Partial<Tier2Deps>;
}

const POLL_INTERVAL_MS = 250;
const TEARDOWN_GRACE_MS = 500;
const MAX_MESSAGE_CHARS = 400;
const MAX_CONSOLE_ANOMALIES = 20;

const PLAYWRIGHT_INSTALL_HINT = "install with: npm i -g @playwright/cli";

export interface AriaDiff {
  added: number;
  removed: number;
  sample: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capMessage(text: string, max = MAX_MESSAGE_CHARS): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

const CREDENTIAL_PARAM = /(?:token|key|secret|password|sig|auth)/i;

/** Strip userinfo and credential-like query params before a URL reaches a receipt. */
export function redactUrl(raw: string): string {
  const cleaned = redactSecrets(raw);
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    return redactSecrets(
      cleaned
        .replace(/\/\/[^/@\s]+@/g, "//")
        .replace(
          /([?&][^=&#\s]*(?:token|key|secret|password|sig|auth)[^=&#\s]*=)[^&#\s]*/gi,
          "$1[REDACTED]"
        )
    );
  }
  let changed = url.username.length > 0 || url.password.length > 0;
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) {
    if (CREDENTIAL_PARAM.test(name)) {
      url.searchParams.set(name, "[REDACTED]");
      changed = true;
    }
  }
  return changed ? url.toString() : cleaned;
}

/** Redact secrets, then sanitize every URL embedded in free text. */
export function redactText(text: string): string {
  return redactSecrets(text).replace(/\bhttps?:\/\/[^\s"'<>]+/g, (match) => redactUrl(match));
}

/** Simple multiset line diff; null when the two snapshots are identical. */
export function diffAriaLines(baseline: string, current: string): AriaDiff | null {
  const baselineLines = baseline
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const currentLines = current
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const remaining = new Map<string, number>();
  for (const line of baselineLines) {
    remaining.set(line, (remaining.get(line) ?? 0) + 1);
  }
  const addedLines: string[] = [];
  for (const line of currentLines) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) {
      remaining.set(line, count - 1);
    } else {
      addedLines.push(line);
    }
  }
  const removedLines: string[] = [];
  for (const [line, count] of remaining) {
    for (let index = 0; index < count; index += 1) {
      removedLines.push(line);
    }
  }

  if (addedLines.length === 0 && removedLines.length === 0) {
    return null;
  }
  const sample = [
    ...removedLines.slice(0, 3).map((line) => `- ${line}`),
    ...addedLines.slice(0, 3).map((line) => `+ ${line}`),
  ];
  return { added: addedLines.length, removed: removedLines.length, sample };
}

function routeSlug(route: string): string {
  const pathOnly = route.split(/[?#]/, 1)[0] ?? route;
  const slug = pathOnly
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return slug || "root";
}

function isEsrch(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ESRCH";
}

function defaultRunPlaywright(
  binary: string,
  args: string[],
  options: { cwd: string }
): Promise<PlaywrightRunResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      binary,
      args,
      { cwd: options.cwd, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(error);
          return;
        }
        const rawCode = error ? (error as { code?: number | string }).code : 0;
        resolvePromise({
          code: typeof rawCode === "number" ? rawCode : error ? 1 : 0,
          stdout: stdout?.toString() ?? "",
          stderr: stderr?.toString() ?? "",
        });
      }
    );
  });
}

const DEFAULT_DEPS: Tier2Deps = {
  spawn,
  fetch: (...args) => globalThis.fetch(...args),
  sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
  now: () => Date.now(),
  runPlaywright: defaultRunPlaywright,
};

async function terminateProcessGroup(
  child: ChildProcess,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (!isEsrch(error)) {
      throw error;
    }
  }
  await sleep(TEARDOWN_GRACE_MS);
  // Always signal the whole group: the shell can exit on SIGTERM while a grandchild
  // dev server survives. ESRCH means the group is already gone.
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!isEsrch(error)) {
      throw error;
    }
  }
}

async function waitForReady(
  url: string,
  timeoutSec: number,
  serverDown: () => boolean,
  deps: Tier2Deps
): Promise<{ ready: boolean; reason?: string }> {
  const timeoutMs = timeoutSec * 1000;
  const startedAt = deps.now();
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / POLL_INTERVAL_MS));
  const downReason = `Preview server exited before ${redactUrl(url)} was ready`;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (serverDown()) {
      return { ready: false, reason: downReason };
    }
    try {
      const response = await deps.fetch(url, { method: "GET" });
      if (response.status >= 200 && response.status < 300) {
        return { ready: true };
      }
    } catch {
      // Connection refused while the server starts; retry until the deadline.
    }
    if (deps.now() - startedAt >= timeoutMs) {
      break;
    }
    await deps.sleep(POLL_INTERVAL_MS);
  }

  if (serverDown()) {
    return { ready: false, reason: downReason };
  }
  return {
    ready: false,
    reason: `Preview server did not become ready at ${redactUrl(url)} within ${timeoutSec}s`,
  };
}

async function recordArtifact(
  artifacts: RuntimeArtifact[],
  route: string,
  kind: RuntimeArtifact["kind"],
  filePath: string
): Promise<void> {
  const contents = await readFile(filePath);
  artifacts.push({
    route,
    kind,
    path: filePath,
    sha256: createHash("sha256").update(contents).digest("hex"),
    bytes: contents.length,
  });
}

function parseConsoleErrors(stdout: string): string[] {
  return stdout
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !line.startsWith("###"))
    .map((line) => line.replace(/^\[(?:error|err)\]\s*/i, "").trim())
    .filter((line) => line.length > 0);
}

interface CaptureParams {
  binary: string;
  cwd: string;
  session: string;
  readyOrigin: string;
  routes: string[];
  capture: Tier2Config["capture"];
  artifactDir: string;
  baselineDir: string;
  updateBaseline: boolean;
  deps: Tier2Deps;
}

interface CaptureOutcome {
  skipped: boolean;
  reason?: string;
  artifacts: RuntimeArtifact[];
  anomalies: Tier2Anomaly[];
  baselinePaths: string[];
}

async function checkPlaywright(
  binary: string,
  cwd: string,
  deps: Tier2Deps
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const missing = `${binary} not found; ${PLAYWRIGHT_INSTALL_HINT}`;
  let result: PlaywrightRunResult;
  try {
    result = await deps.runPlaywright(binary, ["--version"], { cwd });
  } catch (error) {
    const detail = capMessage(redactText(errorMessage(error)), 200);
    return { ok: false, reason: `${missing} (${detail})` };
  }
  if (result.code !== 0) {
    return { ok: false, reason: `${missing} (--version exited ${result.code})` };
  }
  return { ok: true };
}

async function ariaDiffAnomaly(
  route: string,
  slug: string,
  currentPath: string,
  baselineDir: string
): Promise<Tier2Anomaly | null> {
  const baselinePath = join(baselineDir, `${slug}.aria.yml`);
  let baseline: string;
  try {
    baseline = await readFile(baselinePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const current = await readFile(currentPath, "utf8");
  const diff = diffAriaLines(baseline, current);
  if (!diff) {
    return null;
  }
  const sample = diff.sample.length > 0 ? `; ${diff.sample.join("; ")}` : "";
  return {
    severity: "warning",
    source: "aria-diff",
    message: capMessage(
      redactText(
        `ARIA snapshot for ${route} changed (+${diff.added} added, -${diff.removed} removed)${sample}`
      )
    ),
  };
}

async function captureWithPlaywright(params: CaptureParams): Promise<CaptureOutcome> {
  const { deps } = params;
  const version = await checkPlaywright(params.binary, params.cwd, deps);
  if (!version.ok) {
    return {
      skipped: true,
      reason: version.reason,
      artifacts: [],
      anomalies: [],
      baselinePaths: [],
    };
  }

  await mkdir(params.artifactDir, { recursive: true });
  const artifacts: RuntimeArtifact[] = [];
  const anomalies: Tier2Anomaly[] = [];
  const baselinePaths: string[] = [];
  const sessionArgs = [`-s=${params.session}`];
  let failure: string | undefined;

  const run = async (args: string[], label: string): Promise<string> => {
    const result = await deps.runPlaywright(params.binary, args, { cwd: params.cwd });
    if (result.code !== 0) {
      const detail = capMessage(redactText((result.stderr || result.stdout).trim()), 300);
      throw new Error(`${label} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
    }
    return result.stdout;
  };

  try {
    await run([...sessionArgs, "open"], "playwright open");
    for (const route of params.routes) {
      const url = new URL(route.startsWith("/") ? route : `/${route}`, params.readyOrigin);
      const slug = routeSlug(route);
      await run([...sessionArgs, "goto", url.toString()], `playwright goto ${redactUrl(url.toString())}`);

      if (params.capture.includes("aria-snapshot")) {
        const file = join(params.artifactDir, `${slug}.aria.yml`);
        await run([...sessionArgs, "snapshot", `--filename=${file}`], `playwright snapshot ${route}`);
        await recordArtifact(artifacts, route, "aria-snapshot", file);
        if (params.updateBaseline) {
          await mkdir(params.baselineDir, { recursive: true });
          const baselinePath = join(params.baselineDir, `${slug}.aria.yml`);
          await copyFile(file, baselinePath);
          baselinePaths.push(baselinePath);
        } else {
          const anomaly = await ariaDiffAnomaly(route, slug, file, params.baselineDir);
          if (anomaly) {
            anomalies.push(anomaly);
          }
        }
      }

      if (params.capture.includes("screenshot")) {
        const file = join(params.artifactDir, `${slug}.png`);
        await run(
          [...sessionArgs, "screenshot", `--filename=${file}`],
          `playwright screenshot ${route}`
        );
        await recordArtifact(artifacts, route, "screenshot", file);
      }

      if (params.capture.includes("console-errors")) {
        const output = await run([...sessionArgs, "console", "error"], `playwright console ${route}`);
        const redacted = redactText(output);
        const file = join(params.artifactDir, `${slug}.console.txt`);
        await writeFile(file, redacted, "utf8");
        await recordArtifact(artifacts, route, "console-errors", file);
        const errors = parseConsoleErrors(redacted);
        for (const [index, line] of errors.entries()) {
          if (index >= MAX_CONSOLE_ANOMALIES) {
            anomalies.push({
              severity: "warning",
              source: "console",
              message: `${errors.length - MAX_CONSOLE_ANOMALIES} more console errors omitted`,
            });
            break;
          }
          anomalies.push({
            severity: "error",
            source: "console",
            message: capMessage(redactText(`${route}: ${line}`)),
          });
        }
      }
    }
  } catch (error) {
    failure = capMessage(redactText(errorMessage(error)));
    anomalies.push({ severity: "error", source: "playwright", message: failure });
  } finally {
    try {
      await deps.runPlaywright(params.binary, [...sessionArgs, "close"], { cwd: params.cwd });
    } catch {
      // Best effort: the session may already be gone after a failure.
    }
  }

  return {
    skipped: false,
    ...(failure ? { reason: failure } : {}),
    artifacts,
    anomalies,
    baselinePaths,
  };
}

function resolveBaselineDir(repoRoot: string, configured: string): string {
  return isAbsolute(configured) ? configured : resolve(repoRoot, configured);
}

/** Writing baselines must never escape the repository. */
function assertBaselineDirInsideRepo(repoRoot: string, baselineDir: string): void {
  const root = resolve(repoRoot);
  const relativePath = relative(root, baselineDir);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      `verification.tier2.baselineDir must resolve inside the repository root: ${JSON.stringify(baselineDir)}`
    );
  }
}

/**
 * Tier 2 runtime/visual verification: start the preview server, wait for
 * `readyUrl`, capture routes with `playwright-cli`, then always tear the
 * server's process group down.
 */
export async function runTier2(params: RunTier2Params): Promise<Tier2RunResult> {
  const { repoRoot, runId, worktreePath, config } = params;
  if (!config.previewCmd) {
    throw new Error(
      "Tier 2 requires verification.tier2.previewCmd. Set it in loopsync.json (or loopsync.yaml)."
    );
  }
  if (!config.readyUrl) {
    throw new Error(
      "Tier 2 requires verification.tier2.readyUrl. Set it in loopsync.json (or loopsync.yaml)."
    );
  }

  let readyOrigin: string;
  try {
    readyOrigin = new URL(config.readyUrl).origin;
  } catch {
    throw new Error(`Invalid verification.tier2.readyUrl: ${redactUrl(config.readyUrl)}`);
  }

  const deps: Tier2Deps = { ...DEFAULT_DEPS, ...params.deps };
  const startedAt = deps.now();
  const redactedReadyUrl = redactUrl(config.readyUrl);
  const logPath = join(logsDir(repoRoot, runId), "tier2-preview.log");
  const artifactDir = join(runDirectory(repoRoot, runId), "artifacts", "tier2");
  const baselineDir = resolveBaselineDir(repoRoot, config.baselineDir);
  if (params.updateBaseline) {
    assertBaselineDirInsideRepo(repoRoot, baselineDir);
  }

  const artifacts: RuntimeArtifact[] = [];
  const anomalies: Tier2Anomaly[] = [];
  const baselinePaths: string[] = [];
  let status: Tier2Result["status"] = "passed";
  let reason: string | undefined;

  let child: ChildProcess | undefined;
  let exited = false;
  let spawnError: string | null = null;
  const previewChunks: string[] = [];

  try {
    child = deps.spawn(config.previewCmd, {
      cwd: worktreePath,
      shell: true,
      detached: true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer | string) => previewChunks.push(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer | string) => previewChunks.push(chunk.toString()));
    child.once("exit", () => {
      exited = true;
    });
    child.once("close", () => {
      exited = true;
    });
    child.once("error", (error: Error) => {
      spawnError = capMessage(redactText(errorMessage(error)));
      exited = true;
    });

    const readiness = await waitForReady(
      config.readyUrl,
      config.readyTimeoutSec,
      () => exited || spawnError !== null,
      deps
    );
    if (!readiness.ready) {
      status = "failed";
      reason = capMessage(readiness.reason ?? `Preview server not ready at ${redactedReadyUrl}`);
      anomalies.push({ severity: "error", source: "server", message: reason });
    } else if (config.capture.length > 0) {
      const outcome = await captureWithPlaywright({
        binary: config.playwrightCmd,
        cwd: worktreePath,
        session: `loopsync-${runId}`,
        readyOrigin,
        routes: config.routes,
        capture: config.capture,
        artifactDir,
        baselineDir,
        updateBaseline: params.updateBaseline === true,
        deps,
      });
      artifacts.push(...outcome.artifacts);
      anomalies.push(...outcome.anomalies);
      baselinePaths.push(...outcome.baselinePaths);
      if (outcome.skipped) {
        status = "skipped";
        reason = outcome.reason;
      } else if (outcome.reason) {
        status = "failed";
        reason = outcome.reason;
      }
    }
  } catch (error) {
    status = "failed";
    reason = capMessage(redactText(errorMessage(error)));
    anomalies.push({ severity: "error", source: "tier2", message: reason });
  } finally {
    if (child) {
      try {
        await terminateProcessGroup(child, deps.sleep);
      } catch (error) {
        anomalies.push({
          severity: "warning",
          source: "server",
          message: capMessage(redactText(`Preview server teardown failed: ${errorMessage(error)}`)),
        });
      }
    }
    try {
      await mkdir(logsDir(repoRoot, runId), { recursive: true });
      await writeFile(logPath, redactText(previewChunks.join("")), "utf8");
    } catch (error) {
      anomalies.push({
        severity: "warning",
        source: "server",
        message: capMessage(redactText(`Could not write Tier 2 preview log: ${errorMessage(error)}`)),
      });
    }
  }

  if (status !== "skipped" && anomalies.some((anomaly) => anomaly.severity === "error")) {
    status = "failed";
  }

  return {
    status,
    ...(reason ? { reason } : {}),
    readyUrl: redactedReadyUrl,
    durationMs: Math.max(0, deps.now() - startedAt),
    artifacts,
    anomalies,
    ...(params.updateBaseline ? { baselinePaths } : {}),
  };
}
