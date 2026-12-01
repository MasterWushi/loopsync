import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultFreeMem, GB, type FreeMemReader } from "../scheduler/ram.js";

/** Tier 1 checks take the test lock only when free RAM is below this value. */
export const TEST_LOCK_RAM_THRESHOLD_BYTES = 3.0 * GB;

/** A lock file with no valid content is stale after this age (its writer died mid-create). */
const UNREADABLE_LOCK_STALE_MS = 10_000;

export interface LockInfo {
  pid: number;
  /** ISO timestamp of the acquire. */
  acquiredAt: string;
  /** Unique id of this holder, so a release never removes another holder's lock. */
  token: string;
}

export interface LockHandle {
  path: string;
  info: LockInfo;
  release(): Promise<void>;
}

export interface AcquireLockOptions {
  /** Interval between tries while another live process holds the lock. Default 250 ms. */
  pollMs?: number;
  /** Give up after this time and throw. Default 10 minutes. */
  timeoutMs?: number;
  delay?: (ms: number) => Promise<void>;
  isPidAlive?: (pid: number) => boolean;
  /** Pid written into the lock. Defaults to `process.pid`. */
  pid?: number;
}

export interface AcquireTestLockOptions extends AcquireLockOptions {
  freeMem?: FreeMemReader;
  thresholdBytes?: number;
}

export function testLockPath(repoRoot: string): string {
  return join(repoRoot, ".loopsync", "locks", "test.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Locks this process holds, removed synchronously when the process exits. */
const heldLocks = new Map<string, string>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const [path, token] of heldLocks) {
      try {
        const info = parseLockInfo(readFileSync(path, "utf8"));
        if (info?.token === token) {
          unlinkSync(path);
        }
      } catch {
        // Already gone.
      }
    }
    heldLocks.clear();
  });
}

function parseLockInfo(raw: string): LockInfo | null {
  try {
    const value = JSON.parse(raw) as Partial<LockInfo>;
    if (
      typeof value.pid === "number" &&
      typeof value.acquiredAt === "string" &&
      typeof value.token === "string"
    ) {
      return { pid: value.pid, acquiredAt: value.acquiredAt, token: value.token };
    }
  } catch {
    // Fall through.
  }
  return null;
}

async function readLockInfo(path: string): Promise<LockInfo | null> {
  return parseLockInfo(await readFile(path, "utf8"));
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Create the lock file with O_EXCL. Returns false when it already exists. */
async function tryCreate(path: string, info: LockInfo): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      return false;
    }
    throw error;
  }
  let written = false;
  try {
    await handle.writeFile(`${JSON.stringify(info)}\n`);
    written = true;
  } finally {
    await handle.close().catch(() => undefined);
    if (!written) {
      // Do not leave an empty lock file behind: other acquirers would wait on it.
      await unlink(path).catch(() => undefined);
    }
  }
  return true;
}

/** What a stale check saw: `info` is null when the file had no valid content. */
interface StaleSnapshot {
  info: LockInfo | null;
}

/**
 * Returns a snapshot when the lock at `path` is stale (its pid is dead, or it has no valid
 * content for too long). Returns null when it is live or gone.
 */
async function checkStale(path: string, alive: (pid: number) => boolean): Promise<StaleSnapshot | null> {
  let info: LockInfo | null;
  try {
    info = await readLockInfo(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (info) {
    return alive(info.pid) ? null : { info };
  }
  try {
    const { mtimeMs } = await stat(path);
    return Date.now() - mtimeMs > UNREADABLE_LOCK_STALE_MS ? { info: null } : null;
  } catch {
    return null;
  }
}

function sameLock(a: LockInfo | null, b: LockInfo | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.pid === b.pid && a.acquiredAt === b.acquiredAt && a.token === b.token;
}

/**
 * Move a stale lock aside to a unique name (the rename is atomic, so only one taker wins), then
 * re-read it. Delete it only when it is still the same dead lock that `checkStale` saw. When
 * another acquirer replaced the file in the gap, never delete it: put it back and let the caller
 * retry. Returns true when the stale lock was removed.
 */
async function takeOverStale(
  path: string,
  seen: StaleSnapshot,
  alive: (pid: number) => boolean
): Promise<boolean> {
  const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
  const moved = await readLockInfo(aside).catch(() => null);
  if (sameLock(moved, seen.info) && (moved === null || !alive(moved.pid))) {
    await unlink(aside).catch(() => undefined);
    return true;
  }
  // Not the lock we judged stale: restore it. link() fails when a new lock already exists at
  // `path`; then keep the moved file in place rather than delete another holder's lock.
  try {
    await link(aside, path);
    await unlink(aside).catch(() => undefined);
  } catch {
    // Leave `aside` on disk.
  }
  return false;
}

/**
 * Acquire an exclusive lock file. Waits while a live process holds it, takes over a lock whose
 * pid is dead, and releases it on `release()` or when this process exits.
 */
export async function acquireLock(path: string, options: AcquireLockOptions = {}): Promise<LockHandle> {
  const pollMs = options.pollMs ?? 250;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const delay = options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const alive = options.isPidAlive ?? isPidAlive;
  const info: LockInfo = {
    pid: options.pid ?? process.pid,
    acquiredAt: new Date().toISOString(),
    token: randomUUID(),
  };
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    info.acquiredAt = new Date().toISOString();
    if (await tryCreate(path, info)) {
      break;
    }
    const stale = await checkStale(path, alive);
    const removed = stale ? await takeOverStale(path, stale, alive) : false;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for lock ${path}`);
    }
    if (!removed) {
      await delay(pollMs);
    }
  }

  installExitHook();
  heldLocks.set(path, info.token);
  let released = false;
  return {
    path,
    info: { ...info },
    async release() {
      if (released) {
        return;
      }
      released = true;
      if (heldLocks.get(path) === info.token) {
        heldLocks.delete(path);
      }
      const current = await readLockInfo(path).catch(() => null);
      if (current?.token === info.token) {
        await unlink(path).catch(() => undefined);
      }
    },
  };
}

/**
 * Take `.loopsync/locks/test.lock` when free RAM is below the threshold (default 3.0 GB).
 * Returns null when RAM is sufficient and no lock is needed.
 */
export async function acquireTestLock(
  repoRoot: string,
  options: AcquireTestLockOptions = {}
): Promise<LockHandle | null> {
  const { freeMem = defaultFreeMem, thresholdBytes = TEST_LOCK_RAM_THRESHOLD_BYTES, ...lockOptions } =
    options;
  if (freeMem() >= thresholdBytes) {
    return null;
  }
  return acquireLock(testLockPath(repoRoot), lockOptions);
}
