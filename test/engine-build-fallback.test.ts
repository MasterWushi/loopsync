import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LOOPSYNC_CONFIG } from "../src/adapters/detector.js";
import type { RoleConfig } from "../src/config/roles.js";
import type { LaunchCandidate } from "../src/engine/fallback.js";
import { launchWorker } from "../src/engine/steps/build.js";
import { builderLaunchCandidates } from "../src/engine/steps/prepare.js";
import type { WorkerEntry } from "../src/engine/types.js";
import { getHarness } from "../src/harnesses/index.js";
import type { HarnessLaunchOptions, HarnessResult } from "../src/harnesses/types.js";
import { taskSchema, type Task } from "../src/state/store.js";
import { createTelemetryContext } from "../src/telemetry/index.js";
import type { TelemetryReceiver } from "../src/telemetry/receiver.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

function makeRole(overrides: Partial<RoleConfig> = {}): RoleConfig {
  return {
    harness: "claude",
    model: "deepseek-v4.1-flash",
    auth: "oauth_cli",
    envStrip: [],
    sandbox: "none",
    toolProfile: "builder_scoped",
    ...overrides,
  };
}

describe("builderLaunchCandidates", () => {
  it("returns the capped builder role first, then each fallback in order", () => {
    const role = makeRole({
      provider: "primary-provider",
      fallback: [
        { harness: "pi", model: "fallback-one", provider: "opencode-go" },
        { harness: "opencode", model: "fallback-two" },
      ],
    });

    const { candidates, warnings } = builderLaunchCandidates(role);

    expect(candidates).toEqual([
      { harness: "claude", model: "deepseek-v4.1-flash", provider: "primary-provider" },
      { harness: "pi", model: "fallback-one", provider: "opencode-go" },
      { harness: "opencode", model: "fallback-two" },
    ]);
    expect(warnings).toEqual([]);
  });

  it("does not leak the primary provider into a fallback without one", () => {
    const role = makeRole({
      provider: "primary-provider",
      fallback: [{ harness: "pi", model: "fallback-model" }],
    });

    const { candidates } = builderLaunchCandidates(role);

    expect(candidates[1]).toEqual({ harness: "pi", model: "fallback-model" });
  });

  it("returns a single candidate when the role has no fallback", () => {
    const { candidates } = builderLaunchCandidates(makeRole({ model: "only-model" }));

    expect(candidates).toEqual([{ harness: "claude", model: "only-model" }]);
  });

  it("keeps a reasoningEffort every candidate harness supports", () => {
    const role = makeRole({
      harness: "pi",
      model: "primary-model",
      reasoningEffort: "xhigh",
      fallback: [{ harness: "codex", model: "gpt-6.2-sol" }],
    });

    const { candidates, warnings } = builderLaunchCandidates(role);

    expect(candidates.map((candidate) => candidate.reasoningEffort)).toEqual(["xhigh", "xhigh"]);
    expect(warnings).toEqual([]);
  });

  it("caps the primary effort against its harness but keeps it for a fallback that accepts it", () => {
    const role = makeRole({
      harness: "opencode",
      model: "primary-model",
      reasoningEffort: "high",
      fallback: [{ harness: "pi", model: "fallback-model" }],
    });

    const { candidates, warnings } = builderLaunchCandidates(role);

    expect(candidates[0]).toEqual({ harness: "opencode", model: "primary-model" });
    expect(candidates[1]).toEqual({
      harness: "pi",
      model: "fallback-model",
      reasoningEffort: "high",
    });
    expect(warnings).toEqual([
      expect.stringContaining('Dropped reasoningEffort "high" for opencode'),
    ]);
  });

  it("caps a fallback effort against the fallback harness", () => {
    const role = makeRole({
      harness: "pi",
      reasoningEffort: "high",
      fallback: [{ harness: "opencode", model: "fallback-model" }],
    });

    const { candidates, warnings } = builderLaunchCandidates(role);

    expect(candidates[0]).toEqual({
      harness: "pi",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "high",
    });
    expect(candidates[1]).toEqual({ harness: "opencode", model: "fallback-model" });
    expect(warnings).toEqual([
      expect.stringContaining('Dropped reasoningEffort "high" for opencode'),
    ]);
  });
});

function harnessResult(
  options: HarnessLaunchOptions,
  overrides: Partial<HarnessResult> = {}
): HarnessResult {
  return {
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    logPath: options.logPath,
    excerpt: "",
    ...overrides,
  };
}

/** Successful fake launch: leaves a file for loopsync's post-exit commit. */
async function succeed(options: HarnessLaunchOptions): Promise<HarnessResult> {
  await writeFile(join(options.cwd, `task-${options.model}.txt`), "work\n");
  return harnessResult(options);
}

const CLAUDE: LaunchCandidate = { harness: "claude", model: "deepseek-v4.1-flash" };
const PI: LaunchCandidate = {
  harness: "pi",
  model: "deepseek-v4.1-flash",
  provider: "opencode-go",
};

describe("wave builder launch fallback", () => {
  let root: string;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-build-fallback-");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTempDir(root);
  });

  async function setupRepo(): Promise<{ repo: string; baseSha: string; entry: WorkerEntry }> {
    const repo = join(root, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "base\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const task: Task = taskSchema.parse({ id: "T1", title: "Task" });
    return {
      repo,
      baseSha,
      entry: {
        task,
        worktreePath: repo,
        branch: "main",
        prompt: "do the work",
        logPath: join(root, "worker.log"),
      },
    };
  }

  function launchOptions(
    repo: string,
    baseSha: string,
    candidates?: LaunchCandidate[]
  ): Parameters<typeof launchWorker>[1] {
    return {
      repoRoot: repo,
      harness: "claude",
      model: "deepseek-v4.1-flash",
      baseSha,
      timeoutSec: 30,
      config: DEFAULT_LOOPSYNC_CONFIG,
      budget: { maxTaskWallClockSec: 60, maxRunWallClockSec: 600, maxRunUsd: 1 },
      mcpConfigDir: join(root, "mcp"),
      telemetry: createTelemetryContext({
        repoRoot: repo,
        runId: "run1",
        config: { enabled: false },
      }),
      ...(candidates === undefined ? {} : { candidates }),
    };
  }

  it("starts the next candidate when the primary launch throws", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    const claudeLaunch = vi
      .spyOn(getHarness("claude"), "launch")
      .mockRejectedValue(new Error("spawn claude ENOENT"));
    const piLaunch = vi.spyOn(getHarness("pi"), "launch").mockImplementation(succeed);

    const outcome = await launchWorker(entry, launchOptions(repo, baseSha, [CLAUDE, PI]));

    expect(claudeLaunch).toHaveBeenCalledTimes(1);
    expect(piLaunch).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
    expect(outcome.warnings).toContain(
      "Builder fell back to pi/deepseek-v4.1-flash after: claude/deepseek-v4.1-flash: spawn claude ENOENT"
    );
  });

  it("starts the next candidate after an authentication failure", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    vi.spyOn(getHarness("claude"), "launch").mockImplementation(async (options) =>
      harnessResult(options, {
        exitCode: 1,
        excerpt: "Please run `claude login` to continue.",
      })
    );
    const piLaunch = vi.spyOn(getHarness("pi"), "launch").mockImplementation(succeed);

    const outcome = await launchWorker(entry, launchOptions(repo, baseSha, [CLAUDE, PI]));

    expect(piLaunch).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
    expect(outcome.warnings).toContainEqual(
      expect.stringMatching(
        /^Builder fell back to pi\/deepseek-v4\.1-flash after: claude\/deepseek-v4\.1-flash: .*claude login/
      )
    );
  });

  it("never starts a fallback after a non-auth task failure", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    const claudeLaunch = vi
      .spyOn(getHarness("claude"), "launch")
      .mockImplementation(async (options) =>
        harnessResult(options, { exitCode: 2, excerpt: "tests failed" })
      );
    const piLaunch = vi.spyOn(getHarness("pi"), "launch").mockImplementation(succeed);

    const outcome = await launchWorker(entry, launchOptions(repo, baseSha, [CLAUDE, PI]));

    expect(claudeLaunch).toHaveBeenCalledTimes(1);
    expect(piLaunch).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain("Worker exited with code 2");
    expect(outcome.warnings ?? []).not.toContainEqual(
      expect.stringMatching(/Builder fell back/)
    );
  });

  it("reports the existing launch failure when every candidate fails", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    vi.spyOn(getHarness("claude"), "launch").mockRejectedValue(new Error("spawn claude ENOENT"));
    vi.spyOn(getHarness("pi"), "launch").mockImplementation(async (options) =>
      harnessResult(options, { exitCode: 1, excerpt: "Invalid API key" })
    );

    const outcome = await launchWorker(entry, launchOptions(repo, baseSha, [CLAUDE, PI]));

    expect(outcome.ok).toBe(false);
    expect(outcome.result).toBeUndefined();
    expect(outcome.reason).toMatch(
      /^Harness launch failed: All harness candidates failed to launch or authenticate\./
    );
    expect(outcome.reason).toContain("claude/deepseek-v4.1-flash");
    expect(outcome.reason).toContain("pi/deepseek-v4.1-flash");
  });

  it("passes model, provider, and reasoningEffort to the selected harness launch", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    const primary: LaunchCandidate = {
      harness: "claude",
      model: "primary-model",
      reasoningEffort: "xhigh",
    };
    const fallback: LaunchCandidate = {
      harness: "pi",
      model: "fallback-model",
      provider: "opencode-go",
      reasoningEffort: "minimal",
    };
    const claudeSeen: HarnessLaunchOptions[] = [];
    vi.spyOn(getHarness("claude"), "launch").mockImplementation(async (options) => {
      claudeSeen.push(options);
      throw new Error("spawn claude ENOENT");
    });
    const piSeen: HarnessLaunchOptions[] = [];
    vi.spyOn(getHarness("pi"), "launch").mockImplementation(async (options) => {
      piSeen.push(options);
      return succeed(options);
    });

    await launchWorker(entry, launchOptions(repo, baseSha, [primary, fallback]));

    expect(claudeSeen[0]).toMatchObject({ model: "primary-model", reasoningEffort: "xhigh" });
    expect(piSeen[0]).toMatchObject({
      model: "fallback-model",
      provider: "opencode-go",
      reasoningEffort: "minimal",
    });
  });

  it("passes claude telemetry launch fields only to a claude candidate", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    const receiver: TelemetryReceiver = {
      url: "http://127.0.0.1:4318",
      port: 4318,
      token: "test-token",
      hookUrl: () => "http://127.0.0.1:4318/hook/T1/1",
      transcripts: () => [],
      exportErrors: () => 0,
      flush: async () => {},
      close: async () => {},
    };
    const claudeSeen: HarnessLaunchOptions[] = [];
    vi.spyOn(getHarness("claude"), "launch").mockImplementation(async (options) => {
      claudeSeen.push(options);
      throw new Error("spawn claude ENOENT");
    });
    const piSeen: HarnessLaunchOptions[] = [];
    vi.spyOn(getHarness("pi"), "launch").mockImplementation(async (options) => {
      piSeen.push(options);
      return succeed(options);
    });

    const outcome = await launchWorker(entry, {
      ...launchOptions(repo, baseSha, [CLAUDE, PI]),
      claudeTelemetry: { receiver, runDir: join(root, "run"), content: false },
    });

    expect(outcome.ok).toBe(true);
    expect(claudeSeen[0]?.telemetryEnv).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
    });
    expect(claudeSeen[0]?.telemetrySettingsPath).toContain("T1-a1.settings.json");
    expect(piSeen[0]).not.toHaveProperty("telemetryEnv");
    expect(piSeen[0]).not.toHaveProperty("telemetrySettingsPath");
  });

  it("keeps the old single-candidate behavior when candidates are absent", async () => {
    const { repo, baseSha, entry } = await setupRepo();
    const claudeLaunch = vi.spyOn(getHarness("claude"), "launch").mockImplementation(succeed);
    const piLaunch = vi.spyOn(getHarness("pi"), "launch").mockImplementation(succeed);

    const outcome = await launchWorker(entry, launchOptions(repo, baseSha));

    expect(claudeLaunch).toHaveBeenCalledTimes(1);
    expect(piLaunch).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    expect(outcome.warnings ?? []).not.toContainEqual(
      expect.stringMatching(/Builder fell back/)
    );
  });
});
