import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeWave,
  waveInputSchema,
  type WaveDeps,
  type WaveInput,
} from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import { runDirectory, tasksJsonSchema, writeRunState, writeTasks } from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "run1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };

interface Fixture {
  repo: string;
}

/** Temp repo, run state, and a run worktree, as `wave` expects them. */
async function setupRun(root: string, extraConfig: Record<string, unknown> = {}): Promise<Fixture> {
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);

  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n\nTest instructions.\n");
  await writeFixture(repo, "README.md", "base\n");
  const config = {
    verification: { tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }] },
    ...extraConfig,
  };
  await writeFixture(repo, "loopsync.json", JSON.stringify(config));
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  await writeFixture(runDirectory(repo, RUN_ID), "SPEC.md", "# SPEC\n\nPinned contract.\n");

  const tasks = tasksJsonSchema.parse({
    runId: RUN_ID,
    specSha256: "0".repeat(64),
    baseBranch: "main",
    currentWave: 0,
    tasks: [
      {
        id: "T1",
        title: "First",
        wave: 0,
        dependsOn: [],
        ownedPaths: [],
        status: "pending",
        attempts: 0,
        failureHashes: [],
        commitSha: null,
      },
    ],
  });
  await writeTasks(repo, RUN_ID, tasks);

  const now = new Date().toISOString();
  await writeRunState(repo, RUN_ID, {
    runId: RUN_ID,
    baseBranch: "main",
    baseSha: worktree.baseSha,
    worktreePath: worktree.path,
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });

  return { repo };
}

/** Fake harness: edits a file in the worker worktree and commits it. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-harness.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'file="task-$(basename "$(pwd)").txt"',
      'printf "work\\n" > "$file"',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake task commit" >/dev/null',
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

/** Fake harness that only leaves a marker, so a test can prove it never ran. */
async function writeMarkerHarness(root: string): Promise<{ bin: string; marker: string }> {
  const marker = join(root, "worker-started");
  const path = join(root, "marker-harness.sh");
  await writeFile(path, ["#!/bin/sh", "set -eu", `printf started > '${marker}'`, ""].join("\n"));
  await chmod(path, 0o755);
  return { bin: path, marker };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runWave(
  repo: string,
  overrides: Partial<WaveInput> = {}
): Promise<Awaited<ReturnType<typeof executeWave>>> {
  const input = waveInputSchema.parse({
    runId: RUN_ID,
    maxWorkers: 1,
    dryRun: false,
    ...overrides,
  });
  return executeWave(input, { repoRoot: repo }, NO_WAIT);
}

/** The value after `--model` in a planned harness command. */
function modelArg(args: string[]): string | undefined {
  const index = args.indexOf("--model");
  return index < 0 ? undefined : args[index + 1];
}

async function readTelemetryEvents(repo: string): Promise<Array<Record<string, unknown>>> {
  const path = join(repo, ".loopsync", "telemetry", RUN_ID, "events.jsonl");
  const content = await readFile(path, "utf8");
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("wave builder role routing", () => {
  let root: string;
  let home: string;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    root = await makeTempDir("loopsync-wave-roles-");
    home = await makeTempDir("loopsync-home-");
    for (const key of ["LOOPSYNC_HOME", "LOOPSYNC_PI_BIN", "LOOPSYNC_CLAUDE_BIN"]) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.LOOPSYNC_HOME = home;
  });

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedEnv.clear();
    await removeTempDir(home);
    await removeTempDir(root);
  });

  it("lets --role override the repo roles.builder model", async () => {
    const fixture = await setupRun(root, { roles: { builder: { model: "repo-builder-model" } } });

    const result = await runWave(fixture.repo, {
      dryRun: true,
      roles: ["builder=pi:cli-builder-model"],
    });

    expect(result.harness).toBe("pi");
    expect(result.plan).toHaveLength(1);
    const args = result.plan[0]?.argv.args ?? [];
    expect(modelArg(args)).toBe("cli-builder-model");
    expect(args).not.toContain("repo-builder-model");
  });

  it("uses the built-in builder default when no layer sets a role", async () => {
    const fixture = await setupRun(root);

    const result = await runWave(fixture.repo, { dryRun: true });

    expect(result.harness).toBe("claude");
    expect(result.plan).toHaveLength(1);
    expect(modelArg(result.plan[0]?.argv.args ?? [])).toBe("deepseek-v4.1-flash");
  });

  it("rejects a Claude builder model before a worker starts", async () => {
    const fixture = await setupRun(root);
    const { bin, marker } = await writeMarkerHarness(root);
    process.env.LOOPSYNC_PI_BIN = bin;

    let caught: unknown;
    try {
      await runWave(fixture.repo, { roles: ["builder=pi:claude-sonnet-5-5"] });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/builder role must not use a Claude model/);
    expect(message).toContain("claude-sonnet-5-5");
    expect(message).toContain("cli");
    expect(await fileExists(marker)).toBe(false);
  });

  it("maps repo harness.model to the builder model and still lets --role win", async () => {
    const fixture = await setupRun(root, { harness: { model: "harness-model" } });

    const mapped = await runWave(fixture.repo, { dryRun: true });
    expect(modelArg(mapped.plan[0]?.argv.args ?? [])).toBe("harness-model");

    const overridden = await runWave(fixture.repo, {
      dryRun: true,
      roles: ["builder=pi:cli-model"],
    });
    expect(modelArg(overridden.plan[0]?.argv.args ?? [])).toBe("cli-model");
  });

  it("records role, harness, model, and provider on attempt events", async () => {
    const fixture = await setupRun(root);
    process.env.LOOPSYNC_PI_BIN = await writeFakeHarness(root);

    const result = await runWave(fixture.repo, {
      roles: ["builder=pi:custom-model@custom-provider"],
    });
    expect(result.passed).toBe(true);

    const events = await readTelemetryEvents(fixture.repo);
    const start = events.find((event) => event.kind === "attempt.start");
    const end = events.find((event) => event.kind === "attempt.end");
    expect(start).toMatchObject({
      role: "builder",
      harness: "pi",
      model: "custom-model",
      provider: "custom-provider",
    });
    expect(end).toMatchObject({
      role: "builder",
      harness: "pi",
      model: "custom-model",
      provider: "custom-provider",
    });
  });

  it("drops a reasoningEffort the builder harness does not support", async () => {
    // "ultra" stays unsupported by Claude both before and after the reasoning-effort wiring.
    // The built-in pi fallback inherits the requested effort and drops it too.
    const fixture = await setupRun(root, { roles: { builder: { reasoningEffort: "ultra" } } });

    const result = await runWave(fixture.repo, { dryRun: true });

    expect(result.warnings).toContainEqual(
      expect.stringContaining('Dropped reasoningEffort "ultra" for claude')
    );
    expect(result.warnings).toContainEqual(
      expect.stringContaining('Dropped reasoningEffort "ultra" for pi')
    );
    expect(result.warnings.filter((warning) => warning.startsWith("Dropped reasoningEffort"))).toHaveLength(
      2
    );
  });
});
