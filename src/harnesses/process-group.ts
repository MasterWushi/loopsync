import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/**
 * Shared process-group helper. On POSIX each child gets its own process group
 * (`detached: true`), so loopsync can stop the child and every descendant together.
 * On Windows the stop sequence is `taskkill /PID <pid> /T /F`.
 */

export const usesProcessGroups = process.platform !== "win32";

/** Default grace after SIGINT before SIGTERM. */
export const DEFAULT_INT_GRACE_MS = 3_000;
/** Default grace after SIGTERM before SIGKILL. */
export const DEFAULT_TERM_GRACE_MS = 5_000;

export interface StopStep {
  signal: NodeJS.Signals;
  /** Wait after this signal before the next step. */
  graceMs: number;
}

export interface StopProcessGroupOptions {
  /** Signals sent before the final SIGKILL. Default SIGINT (3 s), then SIGTERM (5 s). */
  steps?: readonly StopStep[];
  /** Destroy the child's stdio pipes first. Default true. */
  destroyStdio?: boolean;
  /**
   * Wait between steps. Default: poll until the group is gone or `ms` passes.
   * Tests can inject a fake.
   */
  wait?: (ms: number, pid: number) => Promise<void>;
  /** Throw signal errors other than ESRCH. Default false (ignore them). */
  strict?: boolean;
}

export function defaultStopSteps(
  intGraceMs: number = DEFAULT_INT_GRACE_MS,
  termGraceMs: number = DEFAULT_TERM_GRACE_MS
): StopStep[] {
  return [
    { signal: "SIGINT", graceMs: intGraceMs },
    { signal: "SIGTERM", graceMs: termGraceMs },
  ];
}

function isEsrch(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

/**
 * Send `signal` to the whole group led by `pid`. Returns false when the group is gone
 * (ESRCH). Other errors are ignored, or thrown when `strict` is true.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0, strict = false): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (isEsrch(error)) return false;
    if (strict) throw error;
    // EPERM and other errors: treat the group as still present.
    return true;
  }
}

/** True while at least one process of the group led by `pid` exists. */
export function groupAlive(pid: number): boolean {
  return signalGroup(pid, 0);
}

const POLL_MS = 50;

async function waitForGroupExit(ms: number, pid: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!groupAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - Date.now()))));
  }
}

const activeGroups = new Set<number>();
const PARENT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

function killActiveGroups(): void {
  for (const pid of activeGroups) signalGroup(pid, "SIGKILL");
}

function onParentSignal(signal: NodeJS.Signals): void {
  killActiveGroups();
  activeGroups.clear();
  removeParentHandlers();
  // Keep the default behavior (exit by signal) when no other handler is installed.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function removeParentHandlers(): void {
  process.removeListener("exit", killActiveGroups);
  for (const signal of PARENT_SIGNALS) process.removeListener(signal, onParentSignal);
}

/** Track a group so a parent exit, SIGINT, or SIGTERM kills it. */
export function trackGroup(pid: number): void {
  if (activeGroups.size === 0) {
    process.on("exit", killActiveGroups);
    for (const signal of PARENT_SIGNALS) process.on(signal, onParentSignal);
  }
  activeGroups.add(pid);
}

export function untrackGroup(pid: number): void {
  if (!activeGroups.delete(pid)) return;
  if (activeGroups.size === 0) removeParentHandlers();
}

/** Number of tracked groups (for tests). */
export function activeGroupCount(): number {
  return activeGroups.size;
}

/**
 * Spawn `cmd` in its own process group (POSIX) and track it. The group is untracked
 * when the child closes.
 */
export function spawnInGroup(cmd: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const child = spawn(cmd, args, { ...options, detached: usesProcessGroups });
  const pid = child.pid;
  if (usesProcessGroups && pid !== undefined) {
    trackGroup(pid);
    child.once("close", () => untrackGroup(pid));
  }
  return child;
}

function taskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.once("error", () => resolve());
    killer.once("close", () => resolve());
  });
}

/**
 * Stop a child and all its descendants: destroy the stdio pipes, then signal the whole
 * group SIGINT, wait, SIGTERM, wait, SIGKILL. Stops early when the group is gone.
 * On Windows, run `taskkill /PID <pid> /T /F`.
 */
export async function stopProcessGroup(
  child: ChildProcess,
  options: StopProcessGroupOptions = {}
): Promise<void> {
  if (options.destroyStdio !== false) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  const pid = child.pid;
  if (!pid) return;
  if (!usesProcessGroups) {
    await taskkill(pid);
    return;
  }
  const wait = options.wait ?? waitForGroupExit;
  const strict = options.strict ?? false;
  try {
    for (const step of options.steps ?? defaultStopSteps()) {
      if (!signalGroup(pid, step.signal, strict)) {
        return;
      }
      await wait(step.graceMs, pid);
    }
    signalGroup(pid, "SIGKILL", strict);
  } finally {
    untrackGroup(pid);
  }
}
