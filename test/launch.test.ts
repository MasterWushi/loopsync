import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchHarness } from "../src/harnesses/launch.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

describe("launchHarness worker environment", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-launch-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("marks every worker spawn with LOOPSYNC_WORKER=1", async () => {
    const logPath = join(dir, "worker.log");
    const result = await launchHarness(
      {
        cmd: process.execPath,
        args: [
          "-e",
          'process.stdout.write(`${process.env.LOOPSYNC_WORKER}:${process.env.EXTRA ?? ""}`)',
        ],
        env: { LOOPSYNC_WORKER: "0", EXTRA: "kept" },
      },
      {
        cwd: dir,
        prompt: "",
        mode: "work",
        timeoutSec: 10,
        mcpConfigDir: dir,
        logPath,
      }
    );

    expect(result.exitCode).toBe(0);
    expect((await readFile(logPath, "utf8")).trim()).toBe("1:kept");
  });

  it("keeps redacted stdout apart from the combined log", async () => {
    const logPath = join(dir, "worker.log");
    const secret = `ghp_${"a1B2c3D4e5".repeat(3)}`;
    const result = await launchHarness(
      {
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write("out ${secret}\\n"); process.stderr.write("err\\n");`,
        ],
      },
      { cwd: dir, prompt: "", mode: "work", timeoutSec: 10, mcpConfigDir: dir, logPath }
    );

    expect(result.stdout).toContain("out ");
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain("err");
    const log = await readFile(logPath, "utf8");
    expect(log).toContain("out ");
    expect(log).toContain("err");
    expect(log).not.toContain(secret);
  });

  it("redacts the telemetry token and OTLP headers value from stdout and the log", async () => {
    const logPath = join(dir, "worker.log");
    const token = "0123456789abcdef".repeat(4);
    const result = await launchHarness(
      {
        cmd: process.execPath,
        args: [
          "-e",
          "for (const k of ['LOOPSYNC_TELEMETRY_TOKEN', 'OTEL_EXPORTER_OTLP_HEADERS']) {" +
            " process.stdout.write(k + '=' + process.env[k] + '\\n');" +
            " process.stderr.write(k + '=' + process.env[k] + '\\n'); }",
        ],
        env: {
          LOOPSYNC_TELEMETRY_TOKEN: token,
          OTEL_EXPORTER_OTLP_HEADERS: `x-loopsync-token=${token}`,
        },
      },
      { cwd: dir, prompt: "", mode: "work", timeoutSec: 10, mcpConfigDir: dir, logPath }
    );

    const log = await readFile(logPath, "utf8");
    for (const text of [result.stdout ?? "", log]) {
      expect(text).not.toContain(token);
      expect(text).toContain("LOOPSYNC_TELEMETRY_TOKEN=[REDACTED:telemetry-token]");
      expect(text).toContain("OTEL_EXPORTER_OTLP_HEADERS=[REDACTED:otlp-headers]");
    }
    expect(result.redactions).toBe(4);
  });

  it("redacts a telemetry token split across two stdout chunks", async () => {
    const logPath = join(dir, "worker.log");
    const token = "fedcba9876543210".repeat(4);
    const result = await launchHarness(
      {
        cmd: process.execPath,
        args: [
          "-e",
          "const t = process.env.LOOPSYNC_TELEMETRY_TOKEN;" +
            " require('node:fs').writeSync(1, 'tok=' + t.slice(0, 32));" +
            " setTimeout(() => require('node:fs').writeSync(1, t.slice(32) + '\\n'), 200);",
        ],
        env: { LOOPSYNC_TELEMETRY_TOKEN: token },
      },
      { cwd: dir, prompt: "", mode: "work", timeoutSec: 10, mcpConfigDir: dir, logPath }
    );

    expect(result.exitCode).toBe(0);
    const log = await readFile(logPath, "utf8");
    for (const text of [result.stdout ?? "", log]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.slice(0, 32));
      expect(text).not.toContain(token.slice(32));
      expect(text).toContain("tok=[REDACTED:telemetry-token]");
    }
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("launchHarness process-group reaper", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-launch-reap-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("leaves zero orphans when a grandchild ignores SIGINT and SIGTERM", async () => {
    const childPidFile = join(dir, "child.pid");
    const grandchildPidFile = join(dir, "grandchild.pid");
    const grandchild = join(dir, "grandchild.sh");
    const worker = join(dir, "worker.sh");
    await writeFile(
      grandchild,
      `#!/bin/sh\ntrap '' INT TERM\necho $$ > "${grandchildPidFile}"\nwhile true; do sleep 0.1; done\n`,
      "utf8"
    );
    await writeFile(
      worker,
      `#!/bin/sh\necho $$ > "${childPidFile}"\n/bin/sh "${grandchild}" &\nwait\n`,
      "utf8"
    );
    await chmod(worker, 0o755);

    const started = Date.now();
    const result = await launchHarness(
      { cmd: "/bin/sh", args: [worker] },
      { cwd: dir, prompt: "", mode: "work", timeoutSec: 1, mcpConfigDir: dir, logPath: join(dir, "worker.log") },
      { intGraceMs: 200, termGraceMs: 200 }
    );

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
    const childPid = Number((await readFile(childPidFile, "utf8")).trim());
    const grandchildPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
    expect(childPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);
    // A SIGKILLed orphan can stay a zombie for a moment until init reaps it.
    for (let i = 0; i < 40 && (isAlive(childPid) || isAlive(grandchildPid)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isAlive(childPid)).toBe(false);
    expect(isAlive(grandchildPid)).toBe(false);
  }, 15_000);
});
