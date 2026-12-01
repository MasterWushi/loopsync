import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activeGroupCount,
  defaultStopSteps,
  signalGroup,
  spawnInGroup,
  stopProcessGroup,
  trackGroup,
} from "../src/harnesses/process-group.js";
import type { ChildProcess } from "node:child_process";

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeChild(pid: number | undefined): ChildProcess {
  return { pid, stdin: null, stdout: null, stderr: null } as unknown as ChildProcess;
}

describe.skipIf(process.platform === "win32")("process-group", () => {
  it("defaults to SIGINT 3 s, then SIGTERM 5 s", () => {
    expect(defaultStopSteps()).toEqual([
      { signal: "SIGINT", graceMs: 3_000 },
      { signal: "SIGTERM", graceMs: 5_000 },
    ]);
  });

  it("signals the whole group SIGINT, SIGTERM, then SIGKILL with the grace waits between", async () => {
    const events: string[] = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      events.push(`kill ${String(pid)} ${String(signal)}`);
      return true;
    });
    await stopProcessGroup(fakeChild(4242), {
      steps: defaultStopSteps(10, 20),
      wait: async (ms) => {
        events.push(`wait ${ms}`);
      },
    });
    expect(events).toEqual([
      "kill -4242 SIGINT",
      "wait 10",
      "kill -4242 SIGTERM",
      "wait 20",
      "kill -4242 SIGKILL",
    ]);
  });

  it("stops early when the group is already gone", async () => {
    const signals: string[] = [];
    vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      signals.push(String(signal));
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    await stopProcessGroup(fakeChild(4242), { wait: async () => {} });
    expect(signals).toEqual(["SIGINT"]);
  });

  it("throws non-ESRCH errors only in strict mode", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    expect(signalGroup(4242, "SIGTERM")).toBe(true);
    expect(() => signalGroup(4242, "SIGTERM", true)).toThrow("not permitted");
  });

  it("untracks the group even when a strict stop throws", async () => {
    const before = activeGroupCount();
    trackGroup(4243);
    expect(activeGroupCount()).toBe(before + 1);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    await expect(stopProcessGroup(fakeChild(4243), { strict: true, wait: async () => {} })).rejects.toThrow(
      "not permitted"
    );
    expect(activeGroupCount()).toBe(before);
  });

  it("tracks a spawned group until it closes and reaps a grandchild that ignores signals", async () => {
    const child = spawnInGroup(
      "/bin/sh",
      ["-c", "(trap '' INT TERM; while true; do sleep 0.1; done) & wait"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const pid = child.pid!;
    expect(activeGroupCount()).toBeGreaterThan(0);
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await stopProcessGroup(child, { steps: defaultStopSteps(50, 50) });
    await closed;
    for (let i = 0; i < 40 && signalGroup(pid, 0); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(signalGroup(pid, 0)).toBe(false);
    expect(activeGroupCount()).toBe(0);
  }, 10_000);
});
