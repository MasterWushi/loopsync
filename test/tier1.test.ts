import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTier1Check, stripAnsi } from "../src/verify/tier1.js";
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

  // Fails on the first run, passes on later runs (a marker file records the first run).
  async function flakyCheck(id: string, retries?: number) {
    const script = join(dir, `${id}.cjs`);
    await writeFile(
      script,
      [
        "const fs = require('node:fs');",
        `const marker = ${JSON.stringify(join(dir, `${id}.marker`))};`,
        "if (fs.existsSync(marker)) { console.log('ok'); process.exit(0); }",
        "fs.writeFileSync(marker, '1'); console.log('failure: flaky boom'); process.exit(1);",
      ].join("\n")
    );
    return {
      id,
      cmd: `${node} ${script}`,
      timeoutSec: 30,
      required: true,
      ...(retries !== undefined ? { retries } : {}),
    };
  }

  it("reruns a failed check and marks it flaky when a rerun passes", async () => {
    const result = await runTier1Check(await flakyCheck("flaky"), dir, join(dir, "logs"), 4000, {
      retries: 1,
    });
    expect(result.passed).toBe(true);
    expect(result.flaky).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.failureHash).toBeUndefined();
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts?.[0]).toMatchObject({ exitCode: 1, passed: false });
    expect(result.attempts?.[0]?.failureHash).toMatch(/^[0-9a-f]{16}$/);
    expect(result.attempts?.[1]).toMatchObject({ exitCode: 0, passed: true });
    expect(result.attempts?.[1]?.failureHash).toBeUndefined();
    expect(typeof result.attempts?.[0]?.durationMs).toBe("number");
  });

  it("keeps a log path per attempt so the first failure of a flaky pass is referenced", async () => {
    const result = await runTier1Check(await flakyCheck("flakylog"), dir, join(dir, "logs"), 4000, {
      retries: 1,
    });
    const [first, second] = result.attempts ?? [];
    expect(first?.fullLogPath).toBeTruthy();
    expect(second?.fullLogPath).toBe(result.fullLogPath);
    expect(first?.fullLogPath).not.toBe(second?.fullLogPath);
    expect(await readFile(first!.fullLogPath, "utf8")).toContain("failure: flaky boom");
    expect(await readFile(second!.fullLogPath, "utf8")).toContain("ok");
  });

  it("does not rerun with retries 0; check.retries overrides the option", async () => {
    const none = await runTier1Check(await flakyCheck("none"), dir, join(dir, "logs"));
    expect(none.passed).toBe(false);
    expect(none.flaky).toBe(false);
    expect(none.attempts).toHaveLength(1);
    expect(none.failureHash).toBe(none.attempts?.[0]?.failureHash);

    const overridden = await runTier1Check(
      await flakyCheck("override", 0),
      dir,
      join(dir, "logs"),
      4000,
      { retries: 3 }
    );
    expect(overridden.passed).toBe(false);
    expect(overridden.attempts).toHaveLength(1);
  });

  it("reruns a steadily failing check up to the limit and keeps the last failure", async () => {
    const command = `${node} -e 'console.log("failure: always"); process.exit(2)'`;
    const result = await runTier1Check(
      { id: "always", cmd: command, timeoutSec: 30, required: true, retries: 2 },
      dir,
      join(dir, "logs")
    );
    expect(result.passed).toBe(false);
    expect(result.flaky).toBe(false);
    expect(result.attempts?.map((a) => a.exitCode)).toEqual([2, 2, 2]);
    expect(new Set(result.attempts?.map((a) => a.failureHash)).size).toBe(1);
    expect(result.failureHash).toBe(result.attempts?.[2]?.failureHash);
  });

  it("does not rerun a timed-out check", async () => {
    const result = await runTier1Check(
      { id: "slow", cmd: `${node} -e 'setTimeout(() => {}, 30000)'`, timeoutSec: 1, required: true },
      dir,
      join(dir, "logs"),
      4000,
      { retries: 2 }
    );
    expect(result.passed).toBe(false);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts?.[0]?.timedOut).toBe(true);
  });

  it("sets NO_COLOR and FORCE_COLOR=0 unless check.env overrides them", async () => {
    const cmd = `${node} -e 'console.log(process.env.NO_COLOR + " " + process.env.FORCE_COLOR)'`;
    const plain = await runTier1Check(
      { id: "color", cmd, timeoutSec: 10, required: true },
      dir,
      join(dir, "logs")
    );
    expect(plain.excerpt.trim()).toBe("1 0");

    const overridden = await runTier1Check(
      { id: "color-override", cmd, timeoutSec: 10, required: true, env: { FORCE_COLOR: "1" } },
      dir,
      join(dir, "logs")
    );
    expect(overridden.excerpt.trim()).toBe("1 1");
  });

  it("strips ANSI escape codes from the log, excerpt, and failure hash", async () => {
    const script = join(dir, "ansi.cjs");
    await writeFile(
      script,
      [
        "const colored = process.argv[2] === 'color';",
        "const red = (s) => (colored ? '\\u001b[31m' + s + '\\u001b[39m' : s);",
        "const bold = (s) => (colored ? '\\u001b[1m' + s + '\\u001b[22m' : s);",
        "console.log(red('FAIL') + ' ' + bold('test/a.test.ts > adds'));",
        "console.log(colored ? '\\u001b]8;;http://x\\u0007link\\u001b]8;;\\u0007' : 'link');",
        "process.exit(1);",
      ].join("\n")
    );
    const colored = await runTier1Check(
      { id: "ansi", cmd: `${node} ${script} color`, timeoutSec: 10, required: true },
      dir,
      join(dir, "logs")
    );
    const plain = await runTier1Check(
      { id: "plain", cmd: `${node} ${script} plain`, timeoutSec: 10, required: true },
      dir,
      join(dir, "logs")
    );

    const log = await readFile(colored.fullLogPath, "utf8");
    expect(log).not.toContain("\u001b");
    expect(log).toContain("FAIL test/a.test.ts > adds");
    expect(log).toContain("link");
    expect(colored.excerpt).not.toContain("\u001b");
    expect(colored.excerpt).toContain("FAIL test/a.test.ts > adds");
    expect(colored.failureHash).toBe(plain.failureHash);
  });
});

describe("stripAnsi", () => {
  it("removes color, cursor, and hyperlink sequences and keeps text", () => {
    expect(stripAnsi("\u001b[1;31mred\u001b[0m \u001b[2K\u001b[1Gline")).toBe("red line");
    expect(stripAnsi("\u001b]8;;https://x\u0007label\u001b]8;;\u0007")).toBe("label");
    expect(stripAnsi("no codes [1] here")).toBe("no codes [1] here");
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A zombie has exited; it only waits for its new parent (init or a subreaper) to reap it.
    if (process.platform === "linux") {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
      } catch {
        return false;
      }
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForDeath(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

describe.skipIf(process.platform === "win32")("runTier1Check process groups", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-tier1-pg-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("kills a background grandchild of a timed-out check", async () => {
    const pidFile = join(dir, "pid");
    const result = await runTier1Check(
      { id: "hang", cmd: `sleep 60 & echo $! > '${pidFile}'; wait`, timeoutSec: 1, required: true },
      dir,
      join(dir, "logs")
    );

    expect(result.passed).toBe(false);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitForDeath(pid)).toBe(true);
  });

  it("kills a background process left by a passing check and keeps the result", async () => {
    const pidFile = join(dir, "pid");
    const result = await runTier1Check(
      { id: "leftover", cmd: `sleep 60 & echo $! > '${pidFile}'`, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs")
    );

    expect(result.passed).toBe(true);
    expect(result.exitCode).toBe(0);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitForDeath(pid)).toBe(true);
  });
});
