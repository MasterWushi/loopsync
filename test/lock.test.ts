import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GB } from "../src/scheduler/ram.js";
import { acquireLock, acquireTestLock, testLockPath } from "../src/state/lock.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A pid that is certainly dead: a child that already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(child.stdout);
}

describe("test_lock", () => {
  let root: string;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-lock-");
  });

  afterEach(async () => {
    await removeTempDir(root);
  });

  it("creates the lock with pid and timestamp and removes it on release", async () => {
    const lock = await acquireTestLock(root, { freeMem: () => 1 * GB });
    expect(lock).not.toBeNull();
    const path = testLockPath(root);
    expect(lock?.path).toBe(path);
    const info = JSON.parse(await readFile(path, "utf8")) as { pid: number; acquiredAt: string };
    expect(info.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(info.acquiredAt))).toBe(false);
    await lock?.release();
    expect(await exists(path)).toBe(false);
  });

  it("makes a second acquirer wait while the lock is held", async () => {
    const path = testLockPath(root);
    const first = await acquireLock(path);
    let polls = 0;
    let secondAcquired = false;
    const second = acquireLock(path, {
      pollMs: 1,
      delay: async () => {
        polls += 1;
        if (polls === 3) {
          await first.release();
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      },
    }).then((handle) => {
      secondAcquired = true;
      return handle;
    });
    const handle = await second;
    expect(secondAcquired).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(handle.info.token).not.toBe(first.info.token);
    await handle.release();
  });

  it("times out when the holder never releases", async () => {
    const path = testLockPath(root);
    const first = await acquireLock(path);
    await expect(acquireLock(path, { pollMs: 1, timeoutMs: 20 })).rejects.toThrow(/Timed out/);
    await first.release();
  });

  it("takes over a stale lock from a dead pid", async () => {
    const path = testLockPath(root);
    await mkdir(dirname(path), { recursive: true });
    const pid = deadPid();
    await writeFile(path, JSON.stringify({ pid, acquiredAt: new Date(0).toISOString(), token: "old" }));
    const lock = await acquireLock(path, { timeoutMs: 1000 });
    const info = JSON.parse(await readFile(path, "utf8")) as { pid: number; token: string };
    expect(info.pid).toBe(process.pid);
    expect(info.token).not.toBe("old");
    await lock.release();
  });

  it("times out when stale takeover keeps failing", async () => {
    const path = testLockPath(root);
    await mkdir(dirname(path), { recursive: true });
    const pid = deadPid();
    let n = 0;
    const writeStale = () =>
      writeFileSync(path, JSON.stringify({ pid, acquiredAt: new Date(n).toISOString(), token: `stale-${n++}` }));
    writeStale();
    // Each stale check sees a fresh dead lock replace the one it read, so takeover never succeeds.
    await expect(
      acquireLock(path, {
        pollMs: 1,
        timeoutMs: 50,
        isPidAlive: () => {
          writeStale();
          return false;
        },
      })
    ).rejects.toThrow(/Timed out/);
    expect(n).toBeGreaterThan(1);
  });

  it("does not delete a lock replaced by a live holder during takeover", async () => {
    const path = testLockPath(root);
    await mkdir(dirname(path), { recursive: true });
    const dead = deadPid();
    await writeFile(path, JSON.stringify({ pid: dead, acquiredAt: new Date(0).toISOString(), token: "old" }));
    const live = { pid: process.pid, acquiredAt: new Date().toISOString(), token: "live" };
    let replaced = false;
    await expect(
      acquireLock(path, {
        pollMs: 1,
        timeoutMs: 50,
        isPidAlive: (p) => {
          if (p === dead && !replaced) {
            // A third acquirer takes over and creates its lock between the check and the rename.
            replaced = true;
            writeFileSync(path, JSON.stringify(live));
            return false;
          }
          return p !== dead;
        },
      })
    ).rejects.toThrow(/Timed out/);
    expect(replaced).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(live);
    const leftovers = (await readdir(dirname(path))).filter((name) => name !== "test.lock");
    expect(leftovers).toEqual([]);
  });

  it("does not take a lock when free RAM is 3.0 GB or more", async () => {
    expect(await acquireTestLock(root, { freeMem: () => 3.0 * GB })).toBeNull();
    expect(await acquireTestLock(root, { freeMem: () => 16 * GB })).toBeNull();
    expect(await exists(testLockPath(root))).toBe(false);
  });

  it("honours an injected threshold", async () => {
    expect(await acquireTestLock(root, { freeMem: () => 2 * GB, thresholdBytes: 1 * GB })).toBeNull();
    const lock = await acquireTestLock(root, { freeMem: () => 2 * GB, thresholdBytes: 4 * GB });
    expect(lock).not.toBeNull();
    await lock?.release();
  });

  it("release does not remove a lock held by another holder", async () => {
    const path = testLockPath(root);
    const first = await acquireLock(path);
    await writeFile(path, JSON.stringify({ pid: process.pid, acquiredAt: "x", token: "other" }));
    await first.release();
    expect(await exists(path)).toBe(true);
  });

  it("releases the lock when the process exits", async () => {
    const path = testLockPath(root);
    const script = `
      const { acquireLock } = await import(${JSON.stringify(new URL("../src/state/lock.ts", import.meta.url).href)});
      await acquireLock(${JSON.stringify(path)});
      process.exit(0);
    `;
    const scriptPath = `${root}/hold-lock.mts`;
    await writeFile(scriptPath, script);
    const result = spawnSync(process.execPath, ["--import", "tsx", scriptPath], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(await exists(path)).toBe(false);
  });
});
