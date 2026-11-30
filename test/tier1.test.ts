import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTier1Check } from "../src/verify/tier1.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const node = process.execPath;

describe("runTier1Check", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-tier1-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("truncates loudly with 40% head and 60% tail, spilling the full log to disk", async () => {
    const command = `${node} -e 'process.stdout.write("HEAD\\n" + "m".repeat(10000) + "\\nTAIL")'`;
    const result = await runTier1Check(
      { id: "big", cmd: command, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000
    );

    expect(result.passed).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.failureHash).toBeUndefined();
    expect(result.excerpt.startsWith("HEAD")).toBe(true);
    expect(result.excerpt.endsWith("TAIL")).toBe(true);

    const banner = result.excerpt.indexOf("\n\n[... TRUNCATED");
    expect(banner).toBe(1600);
    expect(result.excerpt).toContain("full log saved to");

    const fullLog = await readFile(result.fullLogPath, "utf8");
    expect(fullLog.length).toBe("HEAD\n".length + 10000 + "\nTAIL".length);
    expect(fullLog.startsWith("HEAD")).toBe(true);
    expect(fullLog.endsWith("TAIL")).toBe(true);
  });

  it("does not truncate short output", async () => {
    const command = `${node} -e 'console.log("short")'`;
    const result = await runTier1Check(
      { id: "short", cmd: command, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      4000
    );
    expect(result.truncated).toBe(false);
    expect(result.excerpt.trim()).toBe("short");
  });

  it("normalizes timestamps so identical failures hash the same", async () => {
    const makeCommand = (timestamp: string) =>
      `${node} -e 'console.log("${timestamp}"); console.log("failure: boom"); process.exit(1)'`;

    const first = await runTier1Check(
      { id: "fail", cmd: makeCommand("2025-01-01T00:00:00.000Z"), timeoutSec: 30, required: true },
      dir,
      join(dir, "logs")
    );
    const second = await runTier1Check(
      { id: "fail", cmd: makeCommand("2026-11-29T12:34:56.789Z"), timeoutSec: 30, required: true },
      dir,
      join(dir, "logs")
    );

    expect(first.passed).toBe(false);
    expect(first.exitCode).toBe(1);
    expect(first.failureHash).toBeDefined();
    expect(second.failureHash).toBe(first.failureHash);
    expect(first.fullLogPath).not.toBe(second.fullLogPath);
  });

  it("runs checks non-interactively: CI=true and a closed, non-TTY stdin", async () => {
    // readFileSync(0) blocks until EOF; with an inherited or piped stdin this would hang.
    const script = [
      "const fs = require('fs');",
      "const stdin = fs.readFileSync(0, 'utf8');",
      "console.log(JSON.stringify({ ci: process.env.CI, tty: Boolean(process.stdin.isTTY), stdin }));",
    ].join(" ");
    const result = await runTier1Check(
      { id: "env", cmd: `${node} -e "${script}"`, timeoutSec: 10, required: true },
      dir,
      join(dir, "logs")
    );

    expect(result.passed).toBe(true);
    expect(JSON.parse(result.excerpt.trim())).toEqual({ ci: "true", tty: false, stdin: "" });
  });

  it("lets check-level env override CI and keeps the inherited env", async () => {
    process.env.LOOPSYNC_TIER1_TEST = "inherited";
    try {
      const result = await runTier1Check(
        {
          id: "env-override",
          cmd: `${node} -e 'console.log(process.env.CI + " " + process.env.LOOPSYNC_TIER1_TEST)'`,
          timeoutSec: 10,
          required: true,
          env: { CI: "false" },
        },
        dir,
        join(dir, "logs")
      );
      expect(result.excerpt.trim()).toBe("false inherited");
    } finally {
      delete process.env.LOOPSYNC_TIER1_TEST;
    }
  });

  it("redacts secrets before writing the log and excerpt", async () => {
    const token = "ghp_aaaaaaaaaaaaaaaaaaaaaaaa";
    const command = `${node} -e 'console.log("token=${token}"); process.exit(1)'`;
    const result = await runTier1Check(
      { id: "leak", cmd: command, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs")
    );

    const log = await readFile(result.fullLogPath, "utf8");
    expect(log).not.toContain(token);
    expect(log).toContain("[REDACTED:github-token]");
    expect(result.excerpt).not.toContain(token);
    expect(result.passed).toBe(false);
  });
});
