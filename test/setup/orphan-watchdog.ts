// Orphan watchdog for vitest forks workers.
// Upstream vitest bug (https://github.com/vitest-dev/vitest/issues/11241, #11915): when the vitest
// main process dies without pool teardown, a forks worker loses its IPC channel and loops on
// "Channel closed" errors until V8 runs out of memory. This watchdog runs on its own
// worker_threads thread, so it keeps running even while the main thread is stuck in a
// synchronous or error loop. When the parent pid changes, it SIGKILLs its own process.
// Only node built-ins and erasable TypeScript syntax: Node can import this file directly.
import { Worker } from "node:worker_threads";

const STARTED = Symbol.for("loopsync.orphanWatchdog.started");

// The parent pid is recorded on the main thread and passed in: the worker thread can take
// about a second to boot, and the parent may already be dead by then.
const WATCHDOG_SOURCE = `
const { workerData } = require("node:worker_threads");
setInterval(() => {
  try {
    if (process.ppid !== workerData.parent) process.kill(process.pid, "SIGKILL");
  } catch {}
}, workerData.intervalMs);
`;

export function startOrphanWatchdog(intervalMs = 1000): boolean {
  try {
    // Forks workers have an IPC channel; threads workers and the main process do not.
    if (typeof process.send !== "function") return false;
    const g = globalThis as Record<symbol, unknown>;
    if (g[STARTED]) return false;
    g[STARTED] = true;
    const parent = process.ppid;
    const worker = new Worker(WATCHDOG_SOURCE, { eval: true, workerData: { intervalMs, parent } });
    worker.on("error", () => {});
    worker.unref();
    return true;
  } catch {
    return false;
  }
}

startOrphanWatchdog();
