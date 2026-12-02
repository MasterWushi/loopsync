import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWorkerPrompt } from "../src/engine/prompt.js";
import { logsDir, runDirectory, taskSchema, tasksJsonSchema } from "../src/state/store.js";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

describe("worker prompt golden", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "loopsync-prompt-golden-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("renders a byte-identical prompt with no previous logs", async () => {
    const candidatePath = join(root, "candidate");
    await mkdir(candidatePath, { recursive: true });
    await writeFile(join(candidatePath, "AGENTS.md"), "# Agents\nRead INVARIANTS.md.\n");
    await mkdir(runDirectory(root, "run-golden"), { recursive: true });
    await writeFile(join(runDirectory(root, "run-golden"), "SPEC.md"), "# Spec\n1. Do the thing.\n");

    const prompt = await buildWorkerPrompt({
      candidatePath,
      repoRoot: root,
      runId: "run-golden",
      wave: 0,
      task: taskSchema.parse({ id: "T1", title: "First task", ownedPaths: ["src/a.ts"] }),
      budget: tasksJsonSchema.parse({ runId: "run-golden" }).budget,
      maxRetries: 3,
      harness: "claude",
    });

    expect(prompt).toBe(await readFile(join(fixtures, "worker-prompt-basic.txt"), "utf8"));
  });

  it("renders a byte-identical retry prompt with logs, context, reuse note, and suffix", async () => {
    const candidatePath = join(root, "candidate");
    await mkdir(candidatePath, { recursive: true });
    await mkdir(logsDir(root, "run-golden"), { recursive: true });
    await writeFile(join(runDirectory(root, "run-golden"), "SPEC.md"), "# Spec\n1. Retry.\n");
    await writeFile(
      join(logsDir(root, "run-golden"), "wave-2-T7.log"),
      `${"x".repeat(1300)}\nlast worker line\n`
    );
    await writeFile(
      join(logsDir(root, "run-golden"), "wave-2-verify.json"),
      JSON.stringify([
        {
          source: "tier1",
          checkId: "test",
          command: "npm run test",
          exitCode: 1,
          failures: ["FAIL test/a.test.ts > adds", "expected 2 to be 3"],
        },
      ])
    );

    const prompt = await buildWorkerPrompt({
      candidatePath,
      repoRoot: root,
      runId: "run-golden",
      wave: 2,
      task: taskSchema.parse({
        id: "T7",
        title: "Retry task",
        description: "  Fix the adder.  ",
        context: ["src/a.ts:1-10 add — the bug"],
        dependsOn: ["T1", "T2"],
        attempts: 1,
      }),
      budget: { maxTaskWallClockSec: 600, maxRunWallClockSec: 3600, maxRunUsd: 5 },
      maxRetries: 3,
      harness: "pi",
      promptSuffix: "  Extra loop notes.  ",
      reuseNote: "  Reused 2 commits from refs/loopsync/run-golden/T7/a1.  ",
    });

    expect(prompt).toBe(await readFile(join(fixtures, "worker-prompt-retry.txt"), "utf8"));
  });
});
