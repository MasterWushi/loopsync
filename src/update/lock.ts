import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** A lock older than this is considered abandoned. */
export const UPDATE_LOCK_STALE_MS = 30 * 60 * 1000;

export interface UpdateLock {
  path: string;
  release(): Promise<void>;
}

export function updateLockPath(home: string): string {
  return join(home, "update.lock");
}

interface LockRecord {
  pid: number;
  at: string;
  token: string;
}

async function createLock(path: string): Promise<string> {
  const token = randomBytes(8).toString("hex");
  const record: LockRecord = { pid: process.pid, at: new Date().toISOString(), token };
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  return token;
}

/**
 * Create `update.lock` exclusively. Returns null when a fresh lock is held by
 * another process. A lock older than 30 minutes is removed and retried once.
 */
export async function acquireUpdateLock(
  home: string,
  nowMs: number = Date.now()
): Promise<UpdateLock | null> {
  await mkdir(home, { recursive: true });
  const path = updateLockPath(home);

  let token: string;
  try {
    token = await createLock(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    const stats = await stat(path).catch(() => null);
    if (!stats || nowMs - stats.mtimeMs < UPDATE_LOCK_STALE_MS) {
      return null;
    }
    await rm(path, { force: true });
    try {
      token = await createLock(path);
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
        return null;
      }
      throw retryError;
    }
  }

  return {
    path,
    async release(): Promise<void> {
      try {
        const raw = await readFile(path, "utf8");
        const record = JSON.parse(raw) as Partial<LockRecord>;
        if (record.token !== token) {
          return; // Another process replaced the stale lock; leave its lock alone.
        }
      } catch {
        return;
      }
      await rm(path, { force: true });
    },
  };
}
