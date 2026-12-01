import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GB } from "../src/scheduler/ram.js";
import { acquireLock, testLockPath } from "../src/state/lock.js";
import { defaultLockRoot, runTier1Check } from "../src/verify/tier1.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const node = process.execPath;

/** A command that prints LOCKED or FREE depending on whether the lock file exists. */
function probeCmd(lockPath: string): string {
  return `${node} -e 'process.stdout.write(require("fs").existsSync(${JSON.stringify(lockPath)}) ? "LOCKED" : "FREE")'`;
}

describe("runTier1Check test_lock", () => {
  let dir: string;
  let lockPath: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-tier1-lock-");
    lockPath = testLockPath(dir);
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("holds the test lock during the check when free RAM is below 3.0 GB, then releases it", async () => {
    const result = await runTier1Check(
      { id: "probe", cmd: probeCmd(lockPath), timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { freeMem: () => 2.9 * GB }
    );

    expect(result.passed).toBe(true);
    expect(result.excerpt).toBe("LOCKED");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not use the lock when free RAM is exactly 3.0 GB", async () => {
    const result = await runTier1Check(
      { id: "probe", cmd: probeCmd(lockPath), timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { freeMem: () => 3.0 * GB }
    );

    expect(result.excerpt).toBe("FREE");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not wait for a held lock when free RAM is 3.0 GB or more", async () => {
    const held = await acquireLock(lockPath);
    try {
      const result = await runTier1Check(
        { id: "ok", cmd: `${node} -e 'process.exit(0)'`, timeoutSec: 30, required: true },
        dir,
        join(dir, "logs"),
        4000,
        { freeMem: () => 8 * GB, testLock: { timeoutMs: 200, pollMs: 10 } }
      );
      expect(result.passed).toBe(true);
    } finally {
      await held.release();
    }
  });

  it("waits for a held lock when free RAM is low", async () => {
    const held = await acquireLock(lockPath);
    let finished = false;
    const pending = runTier1Check(
      { id: "ok", cmd: `${node} -e 'process.exit(0)'`, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { freeMem: () => 1 * GB, testLock: { pollMs: 10 } }
    ).then((result) => {
      finished = true;
      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(finished).toBe(false);
    await held.release();

    const result = await pending;
    expect(result.passed).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("releases the lock after a failed check", async () => {
    const result = await runTier1Check(
      { id: "fail", cmd: `${node} -e 'process.exit(3)'`, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { freeMem: () => 1 * GB }
    );

    expect(result.passed).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("releases the lock after a timed-out check", async () => {
    const result = await runTier1Check(
      { id: "slow", cmd: `${node} -e 'setTimeout(() => {}, 60000)'`, timeoutSec: 0.3, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { freeMem: () => 1 * GB }
    );

    expect(result.passed).toBe(false);
    expect(result.attempts?.[0]?.timedOut).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("uses the main checkout as the lock root inside a loopsync worktree", () => {
    const root = join(dir, "repo");
    expect(defaultLockRoot(join(root, ".loopsync", "worktrees", "run-1"))).toBe(root);
    expect(defaultLockRoot(root)).toBe(root);
  });
});
