import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ciAction } from "../src/actions/ci.js";
import { defineAction, invokeAction } from "../src/actions/define-action.js";
import { judgeLabelAction } from "../src/actions/judge-label.js";
import { writeRunState } from "../src/state/store.js";
import { flushTelemetry } from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

async function readJsonl(path: string): Promise<Record<string, unknown>[]> {
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

class DemoError extends Error {
  constructor() {
    super("demo failed with token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
    this.name = "DemoError";
  }
}

const okAction = defineAction({
  name: "demo-ok",
  description: "test",
  inputSchema: z.object({ runId: z.string().optional() }),
  async handler(input) {
    return { echoed: input.runId ?? null };
  },
});

const failAction = defineAction({
  name: "demo-fail",
  description: "test",
  inputSchema: z.object({ runId: z.string() }),
  async handler(): Promise<never> {
    throw new DemoError();
  },
});

describe("action.call telemetry", () => {
  let repo: string;

  beforeEach(async () => {
    repo = await makeTempDir("loopsync-telemetry-actions-");
  });

  afterEach(async () => {
    await flushTelemetry();
    await removeTempDir(repo);
  });

  it("records a successful CLI call with duration and ok", async () => {
    const result = await invokeAction(okAction, { runId: "run-a" }, { repoRoot: repo }, "cli");
    expect(result).toEqual({ echoed: "run-a" });

    const events = await readJsonl(join(repo, ".loopsync", "telemetry", "run-a", "events.jsonl"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      schema: 1,
      runId: "run-a",
      kind: "action.call",
      action: "demo-ok",
      surface: "cli",
      ok: true,
    });
    expect(typeof events[0]?.durationMs).toBe("number");
    expect(events[0]).not.toHaveProperty("errorName");
    expect(Number.isNaN(Date.parse(String(events[0]?.ts)))).toBe(false);
  });

  it("records a failed MCP call with the error name and rethrows", async () => {
    await expect(
      invokeAction(failAction, { runId: "run-b" }, { repoRoot: repo }, "mcp")
    ).rejects.toThrow(DemoError);

    const events = await readJsonl(join(repo, ".loopsync", "telemetry", "run-b", "events.jsonl"));
    expect(events[0]).toMatchObject({
      kind: "action.call",
      action: "demo-fail",
      surface: "mcp",
      ok: false,
      errorName: "DemoError",
    });
    // The error message is never recorded.
    expect(JSON.stringify(events)).not.toContain("sk-ant");
  });

  it("writes nothing when the input has no runId", async () => {
    await invokeAction(okAction, {}, { repoRoot: repo }, "cli");
    await expect(access(join(repo, ".loopsync", "telemetry"))).rejects.toThrow();
  });

  it("writes nothing when telemetry is disabled in loopsync.json", async () => {
    await writeFixture(repo, "loopsync.json", JSON.stringify({ telemetry: { enabled: false } }));
    await invokeAction(okAction, { runId: "run-c" }, { repoRoot: repo }, "cli");
    await expect(access(join(repo, ".loopsync", "telemetry"))).rejects.toThrow();
  });

  it("does not fail the action when telemetry cannot be written", async () => {
    // A file where the telemetry directory should be makes every append fail.
    await writeFixture(repo, ".loopsync/telemetry", "not a directory\n");
    await expect(
      invokeAction(okAction, { runId: "run-d" }, { repoRoot: repo }, "mcp")
    ).resolves.toEqual({ echoed: "run-d" });
  });
});

describe("ci telemetry", () => {
  let dir: string;
  let savedGh: string | undefined;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-telemetry-ci-");
    savedGh = process.env.LOOPSYNC_GH_BIN;
  });

  afterEach(async () => {
    if (savedGh === undefined) delete process.env.LOOPSYNC_GH_BIN;
    else process.env.LOOPSYNC_GH_BIN = savedGh;
    await flushTelemetry();
    await removeTempDir(dir);
  });

  async function setupCi(conclusion: string, status = "completed"): Promise<string> {
    await initRepo(dir);
    await writeFixture(dir, "README.md", "hello\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await writeRunState(dir, "run-ci", { runId: "run-ci", worktreePath: dir, prNumber: 42 });
    const runsPath = await writeFixture(
      dir,
      "runs.json",
      JSON.stringify([
        {
          databaseId: 7,
          name: "tests",
          status,
          conclusion,
          headSha,
          url: "https://example.test/runs/7",
        },
      ])
    );
    const gh = join(dir, "gh.sh");
    await writeFile(
      gh,
      [
        "#!/bin/sh",
        `if [ "$1 $2" = "run list" ]; then cat '${runsPath}'; exit 0; fi`,
        'if [ "$1 $2" = "run view" ]; then echo "FAIL src/a.test.ts"; exit 0; fi',
        "exit 1",
        "",
      ].join("\n")
    );
    await chmod(gh, 0o755);
    process.env.LOOPSYNC_GH_BIN = gh;
    return headSha;
  }

  it("records a ci.result event and a ci outcome with conclusion, pr, and sha", async () => {
    const headSha = await setupCi("failure");
    await ciAction.handler({ runId: "run-ci" }, { repoRoot: dir });

    const telemetryDir = join(dir, ".loopsync", "telemetry", "run-ci");
    const events = await readJsonl(join(telemetryDir, "events.jsonl"));
    expect(events.find((record) => record.kind === "ci.result")).toMatchObject({
      gitSha: headSha,
      conclusion: "fail",
      pr: 42,
      sha: headSha,
      failed: 1,
    });
    const outcomes = await readJsonl(join(telemetryDir, "outcomes.jsonl"));
    expect(outcomes).toEqual([
      expect.objectContaining({ kind: "ci", conclusion: "fail", pr: 42, sha: headSha }),
    ]);
  });

  it("records no ci outcome while CI is pending", async () => {
    await setupCi("", "in_progress");
    await ciAction.handler({ runId: "run-ci" }, { repoRoot: dir });

    const telemetryDir = join(dir, ".loopsync", "telemetry", "run-ci");
    const events = await readJsonl(join(telemetryDir, "events.jsonl"));
    expect(events.find((record) => record.kind === "ci.result")).toMatchObject({
      conclusion: "pending",
    });
    await expect(access(join(telemetryDir, "outcomes.jsonl"))).rejects.toThrow();
  });
});

describe("judge_label outcome", () => {
  let repo: string;

  beforeEach(async () => {
    repo = await makeTempDir("loopsync-telemetry-judge-label-");
  });

  afterEach(async () => {
    await flushTelemetry();
    await removeTempDir(repo);
  });

  it("records the label and sha in outcomes.jsonl", async () => {
    await judgeLabelAction.handler(
      { runId: "run-j", outcome: "fail", source: "human", sha: "abc123" },
      { repoRoot: repo }
    );

    const outcomes = await readJsonl(
      join(repo, ".loopsync", "telemetry", "run-j", "outcomes.jsonl")
    );
    expect(outcomes).toEqual([
      expect.objectContaining({
        schema: 1,
        runId: "run-j",
        kind: "judge_label",
        label: "fail",
        source: "human",
        sha: "abc123",
        labeled: 0,
      }),
    ]);
  });
});
