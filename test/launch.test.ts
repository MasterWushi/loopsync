import { readFile } from "node:fs/promises";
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
