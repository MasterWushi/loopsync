import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tier2ConfigSchema, type Tier2Config } from "../src/adapters/detector.js";
import {
  diffAriaLines,
  redactUrl,
  runTier2,
  type PlaywrightRunResult,
  type RunPlaywright,
  type Tier2Deps,
} from "../src/verify/tier2.js";
import { makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

class FakeChild extends EventEmitter {
  pid: number | undefined = 54321;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean {
    return true;
  }
}

interface KillCall {
  pid: number;
  signal?: NodeJS.Signals | number;
}

interface PlaywrightOptions {
  missing?: boolean;
  snapshot?: string;
  screenshot?: string;
  consoleOutput?: string;
  failOn?: (args: string[]) => boolean;
}

function makeConfig(overrides: Partial<Tier2Config> = {}): Tier2Config {
  return tier2ConfigSchema.parse({
    enabled: true,
    previewCmd: "npm run preview",
    readyUrl: "http://127.0.0.1:3210/health",
    readyTimeoutSec: 5,
    capture: ["screenshot"],
    ...overrides,
  });
}

function filenameArg(args: string[]): string | undefined {
  return args.find((arg) => arg.startsWith("--filename="))?.slice("--filename=".length);
}

function makePlaywright(
  options: PlaywrightOptions = {}
): RunPlaywright & { calls: string[][] } {
  const calls: string[][] = [];
  const runner: RunPlaywright = async (_binary, args) => {
    calls.push(args);
    if (args[0] === "--version") {
      if (options.missing) {
        const error = new Error("spawn playwright-cli ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return { code: 0, stdout: "playwright-cli 1.0.0", stderr: "" };
    }
    if (options.failOn?.(args)) {
      return { code: 1, stdout: "", stderr: "capture failed" };
    }
    const command = args[1];
    if (command === "snapshot") {
      const filename = filenameArg(args);
      if (filename) {
        await writeFile(filename, options.snapshot ?? "### Snapshot\n- heading [ref=e1]\n", "utf8");
      }
    }
    if (command === "screenshot") {
      const filename = filenameArg(args);
      if (filename) {
        await writeFile(filename, options.screenshot ?? "PNGDATA", "utf8");
      }
    }
    if (command === "console") {
      return { code: 0, stdout: options.consoleOutput ?? "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return Object.assign(runner, { calls });
}

function fakeFetch(statuses: number[]): typeof fetch {
  let calls = 0;
  return (async () => {
    const status = statuses[Math.min(calls, statuses.length - 1)];
    calls += 1;
    return { ok: status >= 200 && status < 300, status } as unknown as Response;
  }) as unknown as typeof fetch;
}

const failingFetch = (async () => {
  throw new Error("ECONNREFUSED");
}) as unknown as typeof fetch;

describe("runTier2", () => {
  let dir: string;
  let killCalls: KillCall[];

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-tier2-");
    killCalls = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      killCalls.push({ pid, ...(signal !== undefined ? { signal } : {}) });
      return true;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTempDir(dir);
  });

  function baseDeps(
    child: FakeChild,
    overrides: Partial<Tier2Deps> = {}
  ): Partial<Tier2Deps> {
    return {
      spawn: vi.fn(() => child) as unknown as Tier2Deps["spawn"],
      fetch: fakeFetch([200]),
      sleep: async () => {},
      now: () => 0,
      ...overrides,
    };
  }

  it("passes once the preview server is ready after N polls and hashes artifacts", async () => {
    const child = new FakeChild();
    const playwright = makePlaywright();
    const polls: number[] = [];
    const fetchMock = (async (url: string | URL | Request) => {
      polls.push(polls.length + 1);
      expect(String(url)).toBe("http://127.0.0.1:3210/health");
      return { status: polls.length < 3 ? 503 : 200 } as unknown as Response;
    }) as unknown as typeof fetch;

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-ready",
      worktreePath: dir,
      config: makeConfig({ capture: ["screenshot"] }),
      deps: baseDeps(child, { fetch: fetchMock, runPlaywright: playwright }),
    });

    expect(result.status).toBe("passed");
    expect(polls).toHaveLength(3);
    expect(result.readyUrl).toBe("http://127.0.0.1:3210/health");
    expect(result.artifacts).toHaveLength(1);
    const artifact = result.artifacts[0]!;
    expect(artifact).toMatchObject({ route: "/", kind: "screenshot" });
    expect(artifact.bytes).toBe("PNGDATA".length);
    expect(artifact.sha256).toBe(createHash("sha256").update("PNGDATA").digest("hex"));
    expect(await readFile(artifact.path, "utf8")).toBe("PNGDATA");

    const commands = playwright.calls
      .filter((args) => args[0] !== "--version")
      .map((args) => args[1] ?? args[0]);
    expect(commands).toEqual(["open", "goto", "screenshot", "close"]);
    expect(commands).not.toContain("snapshot");
    expect(commands).not.toContain("console");
  });

  it("fails on readiness timeout, writes a redacted log, and tears down the group", async () => {
    const child = new FakeChild();
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.emit("data", "token=ghp_aaaaaaaaaaaaaaaaaaaaaaaa\n");
      });
      return child;
    });
    const runPlaywright = vi.fn();
    let clock = 0;

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-timeout",
      worktreePath: dir,
      config: makeConfig({ readyTimeoutSec: 1 }),
      deps: baseDeps(child, {
        spawn: spawnMock as unknown as Tier2Deps["spawn"],
        fetch: failingFetch,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        runPlaywright: runPlaywright as unknown as RunPlaywright,
      }),
    });

    expect(result.status).toBe("failed");
    expect(result.anomalies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: "error", source: "server" }),
      ])
    );
    expect(result.reason).toMatch(/did not become ready/);
    expect(runPlaywright).not.toHaveBeenCalled();

    const group = -child.pid!;
    const termIndex = killCalls.findIndex(
      (call) => call.pid === group && call.signal === "SIGTERM"
    );
    const killIndex = killCalls.findIndex(
      (call) => call.pid === group && call.signal === "SIGKILL"
    );
    expect(termIndex).toBeGreaterThanOrEqual(0);
    expect(killIndex).toBeGreaterThan(termIndex);

    const log = await readFile(
      join(dir, ".loopsync", "runs", "run-timeout", "logs", "tier2-preview.log"),
      "utf8"
    );
    expect(log).not.toContain("ghp_");
    expect(log).toContain("[REDACTED:github-token]");
  });

  it("tears down the server group when Playwright throws", async () => {
    const child = new FakeChild();
    const runPlaywright: RunPlaywright = async (_binary, args) => {
      if (args[0] === "--version") {
        return { code: 0, stdout: "playwright-cli 1.0.0", stderr: "" };
      }
      if (args[1] === "screenshot") {
        throw new Error("playwright exploded");
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-throw",
      worktreePath: dir,
      config: makeConfig({ capture: ["screenshot"] }),
      deps: baseDeps(child, { runPlaywright }),
    });

    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/playwright exploded/);
    expect(result.anomalies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: "error", source: "playwright" }),
      ])
    );

    const group = -child.pid!;
    const termIndex = killCalls.findIndex(
      (call) => call.pid === group && call.signal === "SIGTERM"
    );
    const killIndex = killCalls.findIndex(
      (call) => call.pid === group && call.signal === "SIGKILL"
    );
    expect(termIndex).toBeGreaterThanOrEqual(0);
    expect(killIndex).toBeGreaterThan(termIndex);
  });

  it("skips with an install hint when playwright-cli is missing", async () => {
    const child = new FakeChild();
    const playwright = makePlaywright({ missing: true });

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-skip",
      worktreePath: dir,
      config: makeConfig(),
      deps: baseDeps(child, { runPlaywright: playwright }),
    });

    expect(result.status).toBe("skipped");
    expect(result.reason).toMatch(/playwright-cli not found/);
    expect(result.reason).toMatch(/npm i -g @playwright\/cli/);
    expect(result.anomalies).toEqual([]);
    expect(playwright.calls).toHaveLength(1);
    expect(killCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pid: -child.pid!, signal: "SIGTERM" }),
      ])
    );
  });

  it("redacts userinfo and credential-like query params from URLs", async () => {
    expect(
      redactUrl("https://alice:s3cret@localhost:3000/app?token=abc123&api_key=k&safe=1")
    ).not.toContain("s3cret");
    expect(
      redactUrl("https://alice:s3cret@localhost:3000/app?token=abc123&api_key=k&safe=1")
    ).not.toContain("abc123");
    expect(
      redactUrl("https://alice:s3cret@localhost:3000/app?token=abc123&api_key=k&safe=1")
    ).toContain("safe=1");
    expect(redactUrl("http://localhost:3000/health")).toBe("http://localhost:3000/health");
    expect(redactUrl(`http://localhost/?key=sk-${"x".repeat(24)}`)).not.toContain("sk-xxxx");

    const child = new FakeChild();
    const result = await runTier2({
      repoRoot: dir,
      runId: "run-redact",
      worktreePath: dir,
      config: makeConfig({
        readyUrl: "http://alice:s3cret@127.0.0.1:3210/health?token=abc123",
      }),
      deps: baseDeps(child, { runPlaywright: makePlaywright() }),
    });
    expect(result.status).toBe("passed");
    expect(result.readyUrl).not.toContain("s3cret");
    expect(result.readyUrl).not.toContain("abc123");
  });

  it("emits an aria-diff warning against the baseline snapshot", async () => {
    await writeFixture(
      dir,
      ".loopsync/baselines/tier2/root.aria.yml",
      "- heading A\n- button Save\n"
    );
    const child = new FakeChild();
    const playwright = makePlaywright({
      snapshot: "- heading A\n- button Delete\n",
    });

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-aria",
      worktreePath: dir,
      config: makeConfig({ capture: ["aria-snapshot"] }),
      deps: baseDeps(child, { runPlaywright: playwright }),
    });

    expect(result.status).toBe("passed");
    expect(result.artifacts[0]).toMatchObject({ kind: "aria-snapshot" });
    const anomaly = result.anomalies.find((entry) => entry.source === "aria-diff");
    expect(anomaly).toMatchObject({ severity: "warning", source: "aria-diff" });
    expect(anomaly?.message).toContain("+1 added");
    expect(anomaly?.message).toContain("-1 removed");
    expect(result.anomalies.some((entry) => entry.severity === "error")).toBe(false);
  });

  it("writes captured ARIA snapshots as baselines instead of diffing them", async () => {
    await writeFixture(
      dir,
      ".loopsync/baselines/tier2/root.aria.yml",
      "- heading Old\n- button Delete\n"
    );
    const child = new FakeChild();
    const snapshot = "- heading A\n- button Save\n";

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-aria-write",
      worktreePath: dir,
      config: makeConfig({ capture: ["aria-snapshot"] }),
      updateBaseline: true,
      deps: baseDeps(child, { runPlaywright: makePlaywright({ snapshot }) }),
    });

    expect(result.status).toBe("passed");
    expect(result.anomalies.some((entry) => entry.source === "aria-diff")).toBe(false);
    const baselinePath = join(dir, ".loopsync/baselines/tier2/root.aria.yml");
    expect(result.baselinePaths).toEqual([baselinePath]);
    expect(await readFile(baselinePath, "utf8")).toBe(snapshot);
  });

  it("refuses to write baselines outside the repository", async () => {
    await expect(
      runTier2({
        repoRoot: dir,
        runId: "run-aria-escape",
        worktreePath: dir,
        config: makeConfig({
          capture: ["aria-snapshot"],
          baselineDir: "../outside-baselines",
        }),
        updateBaseline: true,
        deps: baseDeps(new FakeChild(), { runPlaywright: makePlaywright() }),
      })
    ).rejects.toThrow(/inside the repository root/);
  });

  it("turns console error lines into error anomalies and fails", async () => {
    const child = new FakeChild();
    const playwright = makePlaywright({
      consoleOutput: "[error] first failure\n[error] second failure\n",
    });

    const result = await runTier2({
      repoRoot: dir,
      runId: "run-console",
      worktreePath: dir,
      config: makeConfig({ capture: ["console-errors"] }),
      deps: baseDeps(child, { runPlaywright: playwright }),
    });

    expect(result.status).toBe("failed");
    const consoleAnomalies = result.anomalies.filter(
      (entry) => entry.severity === "error" && entry.source === "console"
    );
    expect(consoleAnomalies).toHaveLength(2);
    expect(consoleAnomalies[0]?.message).toContain("first failure");
    expect(result.artifacts[0]).toMatchObject({ kind: "console-errors" });
  });

  it("diffs ARIA lines without emitting anything for identical snapshots", () => {
    expect(diffAriaLines("a\nb\n", "a\nc\n")).toEqual({
      added: 1,
      removed: 1,
      sample: ["- b", "+ c"],
    });
    expect(diffAriaLines("a\nb\n", "a\nb\n")).toBeNull();
  });
});
