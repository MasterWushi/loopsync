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
});
