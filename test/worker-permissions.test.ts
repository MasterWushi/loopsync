import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeWave,
  waveAction,
  waveInputSchema,
  type WaveDeps,
} from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import {
  runDirectory,
  tasksJsonSchema,
  writeRunState,
  writeTasks,
} from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "run1";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };

/** Tier 1 checks whose commands must never become worker Bash permissions. */
const TIER1_CHECKS = [
  { id: "typecheck", cmd: "npm run typecheck", timeoutSec: 10, required: true },
  {
    id: "test",
    cmd: "npm run test",
    quick: "npx vitest related --run {changedFiles}",
    timeoutSec: 10,
    required: true,
  },
];

/** Bash permission prefixes derived from the checks above (the old worker behavior). */
const CHECK_TOOL_PREFIXES = [
  "Bash(npm run typecheck",
  "Bash(npm run test",
  "Bash(npx vitest",
];

interface Fixture {
  root: string;
  repo: string;
}

async function setupRun(root: string): Promise<Fixture> {
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);

  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n\nTest instructions.\n");
  await writeFixture(repo, "README.md", "base\n");
  await writeFixture(
    repo,
    "loopsync.json",
    JSON.stringify({ verification: { tier1: TIER1_CHECKS } })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  const runDir = runDirectory(repo, RUN_ID);
  await writeFixture(runDir, "SPEC.md", "# SPEC\n\nPinned contract.\n");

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

  return { root, repo };
}

/** Fake Claude binary: captures argv and exits non-zero so no Tier 1 check runs. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-claude.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'printf \'%s\\n\' "$@" > "$FAKE_ARGS_OUT"',
      'echo "fake worker failure" >&2',
      "exit 1",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

function claudePrompt(argv: string[]): string {
  return argv[argv.indexOf("-p") + 1] ?? "";
}

function promptFor(harness: string, argv: string[]): string {
  return harness === "claude" ? claudePrompt(argv) : argv.at(-1) ?? "";
}

function allowedTools(argv: string[]): string[] {
  return (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
}

function expectNoCheckTools(allowed: string[]): void {
  for (const prefix of CHECK_TOOL_PREFIXES) {
    expect(allowed.filter((tool) => tool.startsWith(prefix))).toEqual([]);
  }
}

describe("worker permissions (agent proposes, code disposes)", () => {
  let root: string;
  let fixture: Fixture;
  let savedClaudeBin: string | undefined;
  let savedArgsOut: string | undefined;

  beforeEach(async () => {
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
    savedArgsOut = process.env.FAKE_ARGS_OUT;
    root = await makeTempDir("loopsync-worker-permissions-");
    fixture = await setupRun(root);
  });

  afterEach(async () => {
    if (savedClaudeBin === undefined) {
      delete process.env.LOOPSYNC_CLAUDE_BIN;
    } else {
      process.env.LOOPSYNC_CLAUDE_BIN = savedClaudeBin;
    }
    if (savedArgsOut === undefined) {
      delete process.env.FAKE_ARGS_OUT;
    } else {
      process.env.FAKE_ARGS_OUT = savedArgsOut;
    }
    await removeTempDir(root);
  });

  it("dry-run gives Claude workers no Bash rules for Tier 1 check commands", async () => {
    const result = await waveAction.handler(
      waveInputSchema.parse({ runId: RUN_ID, harness: "claude", dryRun: true }),
      { repoRoot: fixture.repo }
    );
    const argv = result.plan[0]?.argv.args ?? [];
    const allowed = allowedTools(argv);

    expect(argv).toContain("--allowedTools");
    expectNoCheckTools(allowed);
    // No other argv slot (prompt, MCP config path, ...) smuggles a check permission in.
    expect(JSON.stringify(result.plan)).not.toContain("Bash(npm run typecheck");
    expect(JSON.stringify(result.plan)).not.toContain("Bash(npx vitest");
    // Read-only commands stay available.
    expect(allowed).toEqual(
      expect.arrayContaining([
        "Bash(rg:*)",
        "Bash(git status:*)",
        "Bash(git diff:*)",
        "Bash(git log:*)",
      ])
    );
  });

  it("renders worker rules that say to edit, report, and exit without running checks", async () => {
    for (const harness of ["claude", "pi", "opencode", "codex"] as const) {
      const result = await waveAction.handler(
        waveInputSchema.parse({ runId: RUN_ID, harness, dryRun: true }),
        { repoRoot: fixture.repo }
      );
      const argv = result.plan[0]?.argv.args ?? [];
      const prompt = promptFor(harness, argv);

      expect(prompt).toContain("Do not run tests, typechecks, builds");
      expect(prompt).toContain("loopsync runs the checks after you exit");
      expect(prompt).toContain("emit the WorkerReport and exit");
      expect(prompt).not.toContain("Run the project's check commands");
      expect(prompt).not.toContain("fast feedback");
      expect(prompt).not.toContain("To run the project's checks");
      expect(prompt).not.toContain("MCP tool");
      expect(prompt).not.toContain("Stop when `verify` passes");
    }
  });

  it("launches a live Claude worker without check-command Bash permissions", async () => {
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    const argsPath = join(root, "args.txt");
    process.env.FAKE_ARGS_OUT = argsPath;

    // The fake worker fails, so the Tier 1 gate is skipped and no check command spawns.
    await executeWave(
      waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 1, dryRun: false }),
      { repoRoot: fixture.repo },
      NO_WAIT
    );

    const lines = (await readFile(argsPath, "utf8")).split("\n");
    const index = lines.indexOf("--allowedTools");
    expect(index).toBeGreaterThanOrEqual(0);
    expectNoCheckTools((lines[index + 1] ?? "").split(","));
  });
});
