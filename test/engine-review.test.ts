import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoleConfig } from "../src/config/roles.js";
import type { LaunchCandidate } from "../src/engine/fallback.js";
import { runReviewStep, type ReviewStepInput } from "../src/engine/steps/review.js";
import type { HarnessLaunchOptions, HarnessResult } from "../src/harnesses/types.js";
import { taskSchema, type Task } from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const SPEC = [
  "# Review feature",
  "",
  "## Acceptance Criteria",
  "",
  "1. **AC-1** — First criterion text.",
  "2. **AC-2** — Second criterion text.",
].join("\n");

const APPROVE = JSON.stringify({
  verdict: "approve",
  summary: "Looks good.",
  criteria: [
    { id: "AC-1", verdict: "pass", reason: "implemented" },
    { id: "AC-2", verdict: "pass", reason: "covered" },
  ],
});

const BLOCK = JSON.stringify({
  verdict: "block",
  summary: "Missing coverage.",
  criteria: [
    { id: "AC-1", verdict: "pass", reason: "implemented" },
    { id: "AC-2", verdict: "fail", reason: "no test for the second criterion" },
  ],
});

interface Fixture {
  repoRoot: string;
  runId: string;
  wave: number;
  baseSha: string;
  sha: string;
  tasks: Task[];
  input: ReviewStepInput;
}

interface LaunchCall {
  candidate: LaunchCandidate;
  options: HarnessLaunchOptions;
}

function makeRole(): RoleConfig {
  return {
    harness: "claude",
    model: "deepseek-v4.1-flash",
    provider: "opencode-go",
    auth: "oauth_cli",
    envStrip: [],
    sandbox: "none",
    toolProfile: "reviewer_readonly",
    fallback: [{ harness: "pi", model: "deepseek-v4.1-flash" }],
  };
}

/** One review worktree per wave suffix, matching runReviewStep's naming. */
function reviewWorktree(repoRoot: string, runId: string, wave: number): string {
  return join(repoRoot, ".loopsync", "worktrees", `${runId}--review-w${wave}`);
}

const fixtures: Fixture[] = [];

async function makeFixture(options: { spec?: string | null } = {}): Promise<Fixture> {
  const repoRoot = await makeTempDir("loopsync-review-");
  const runId = "review-run";
  const wave = 0;
  await initRepo(repoRoot);
  await writeFixture(repoRoot, "src/example.txt", "base line\n");
  await git(repoRoot, ["add", "."]);
  await gitCommit(repoRoot, "base");
  const baseSha = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();

  await writeFixture(repoRoot, "src/example.txt", "base line\nreview change line\n");
  await git(repoRoot, ["add", "."]);
  await gitCommit(repoRoot, "change");
  const sha = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();

  const spec = options.spec === undefined ? SPEC : options.spec;
  if (spec !== null) {
    await writeFixture(repoRoot, join(".loopsync", "runs", runId, "SPEC.md"), spec);
  }

  const tasks: Task[] = [
    taskSchema.parse({
      id: "T1",
      wave,
      title: "Add review step",
      description: "builder-only instruction text",
    }),
  ];
  const input: ReviewStepInput = {
    repoRoot,
    runId,
    wave,
    mode: "shadow",
    role: makeRole(),
    baseSha,
    sha,
    tasks,
    timeoutMs: 60_000,
  };
  const fixture = { repoRoot, runId, wave, baseSha, sha, tasks, input };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await removeTempDir(fixture.repoRoot);
  }
});

/** A fake harness launch that records its call and answers with `respond`. */
function fakeLaunch(
  calls: LaunchCall[],
  respond: (call: LaunchCall) => string | Promise<string> = () => APPROVE
): (candidate: LaunchCandidate, options: HarnessLaunchOptions) => Promise<HarnessResult> {
  return async (candidate, options) => {
    const call = { candidate, options };
    calls.push(call);
    const stdout = await respond(call);
    return {
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      logPath: options.logPath,
      excerpt: "",
      stdout,
    };
  };
}

async function expectReviewWorktreeGone(fixture: Fixture): Promise<void> {
  const path = reviewWorktree(fixture.repoRoot, fixture.runId, fixture.wave);
  await expect(access(path)).rejects.toThrow();
  const worktrees = await git(fixture.repoRoot, ["worktree", "list", "--porcelain"]);
  expect(worktrees).not.toContain(path);
}

describe("runReviewStep", () => {
  it("approves in a separate detached plan worktree using only criteria, tasks, and diff", async () => {
    const fixture = await makeFixture();
    const calls: LaunchCall[] = [];
    let headAtLaunch = "";

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, async (call) => {
        headAtLaunch = (await git(call.options.cwd, ["rev-parse", "HEAD"])).trim();
        return APPROVE;
      }),
    });

    expect(result.verdict).toBe("approve");
    expect(result.mode).toBe("shadow");
    expect(result.sha).toBe(fixture.sha);
    expect(result.harness).toBe("claude");
    expect(result.model).toBe("deepseek-v4.1-flash");
    expect(result.summary).toBe("Looks good.");
    expect(result.criteria).toEqual([
      { id: "AC-1", verdict: "pass", reason: "implemented" },
      { id: "AC-2", verdict: "pass", reason: "covered" },
    ]);

    expect(calls).toHaveLength(1);
    const { options } = calls[0]!;
    expect(options.mode).toBe("plan");
    expect(options.cwd).toBe(reviewWorktree(fixture.repoRoot, fixture.runId, fixture.wave));
    expect(options.cwd).not.toBe(fixture.repoRoot);
    expect(headAtLaunch).toBe(fixture.sha);

    // The prompt is built only from the SPEC criteria, task list, and gated diff.
    expect(options.prompt).toContain("First criterion text.");
    expect(options.prompt).toContain("Second criterion text.");
    expect(options.prompt).toContain("T1: Add review step");
    expect(options.prompt).toContain("+review change line");
    expect(options.prompt).toContain(fixture.baseSha);
    expect(options.prompt).not.toContain("builder-only instruction text");
    expect(options.prompt).not.toContain("WorkerReport");
    // No telemetry or extra MCP plumbing is attached to a review launch.
    expect(options.telemetryEnv).toBeUndefined();
    expect(options.telemetrySettingsPath).toBeUndefined();
    expect(options.extraAllowedTools).toBeUndefined();
    expect(options.extraMcpServers).toBeUndefined();

    await expectReviewWorktreeGone(fixture);
  });

  it("returns a block verdict with failing criteria", async () => {
    const fixture = await makeFixture();
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, () => BLOCK),
    });

    expect(result.verdict).toBe("block");
    expect(result.summary).toBe("Missing coverage.");
    expect(result.criteria).toEqual([
      { id: "AC-1", verdict: "pass", reason: "implemented" },
      { id: "AC-2", verdict: "fail", reason: "no test for the second criterion" },
    ]);
    await expectReviewWorktreeGone(fixture);
  });

  it("forces block when the reviewer approves despite a failing criterion", async () => {
    const fixture = await makeFixture();
    const contradictory = JSON.stringify({
      verdict: "approve",
      summary: "Fine.",
      criteria: [{ id: "AC-1", verdict: "fail", reason: "missing" }],
    });

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch([], () => contradictory),
    });

    expect(result.verdict).toBe("block");
    expect(result.summary).toContain("AC-1");
    expect(result.criteria).toEqual([
      { id: "AC-1", verdict: "fail", reason: "missing" },
      { id: "AC-2", verdict: "fail", reason: "Reviewer did not report this criterion." },
    ]);
  });

  it("returns error when the output has no valid JSON verdict", async () => {
    const fixture = await makeFixture();
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, () => "I think this is probably fine, but I will not say why."),
    });

    expect(result.verdict).toBe("error");
    expect(result.summary).toContain("no valid JSON verdict");
    expect(calls).toHaveLength(1);
    await expectReviewWorktreeGone(fixture);
  });

  it("returns error when the reviewer launch throws on every candidate", async () => {
    const fixture = await makeFixture();

    const result = await runReviewStep(fixture.input, {
      launch: async () => {
        throw new Error("harness exploded");
      },
    });

    expect(result.verdict).toBe("error");
    expect(result.summary).toContain("harness exploded");
    await expectReviewWorktreeGone(fixture);
  });

  it("returns error when the fake launch writes a file in the review worktree", async () => {
    const fixture = await makeFixture();
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, async (call) => {
        await writeFixture(call.options.cwd, "reviewer-note.txt", "tampered\n");
        return APPROVE;
      }),
    });

    expect(result.verdict).toBe("error");
    expect(result.summary).toContain("Review worktree integrity check failed");
    expect(result.summary).toContain("reviewer-note.txt");
    await expectReviewWorktreeGone(fixture);
  });

  it("returns error when the fake launch commits in the review worktree", async () => {
    const fixture = await makeFixture();
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, async (call) => {
        await git(call.options.cwd, [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "--allow-empty",
          "-m",
          "reviewer commit",
        ]);
        return APPROVE;
      }),
    });

    expect(result.verdict).toBe("error");
    expect(result.summary).toContain("HEAD moved");
    await expectReviewWorktreeGone(fixture);
  });

  it("skips without launching when SPEC.md has no acceptance criteria", async () => {
    const fixture = await makeFixture({ spec: "# Nothing\n\nNo criteria here.\n" });
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls),
    });

    expect(result.verdict).toBe("skipped");
    expect(result.summary).toContain("no acceptance criteria");
    expect(calls).toHaveLength(0);
    await expectReviewWorktreeGone(fixture);
  });

  it("skips without launching when the run has no SPEC.md", async () => {
    const fixture = await makeFixture({ spec: null });
    const calls: LaunchCall[] = [];

    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls),
    });

    expect(result.verdict).toBe("skipped");
    expect(result.summary).toContain("No SPEC.md");
    expect(calls).toHaveLength(0);
    await expectReviewWorktreeGone(fixture);
  });

  it("cleans up a stale review worktree before launching", async () => {
    const fixture = await makeFixture();
    const stalePath = reviewWorktree(fixture.repoRoot, fixture.runId, fixture.wave);
    await mkdir(join(fixture.repoRoot, ".loopsync", "worktrees"), { recursive: true });
    await git(fixture.repoRoot, ["worktree", "add", "--detach", stalePath, fixture.baseSha]);
    await writeFixture(stalePath, "stale.txt", "leftover\n");

    const calls: LaunchCall[] = [];
    let headAtLaunch = "";
    const result = await runReviewStep(fixture.input, {
      launch: fakeLaunch(calls, async (call) => {
        headAtLaunch = (await git(call.options.cwd, ["rev-parse", "HEAD"])).trim();
        return APPROVE;
      }),
    });

    expect(result.verdict).toBe("approve");
    expect(calls).toHaveLength(1);
    expect(headAtLaunch).toBe(fixture.sha);
    await expectReviewWorktreeGone(fixture);
  });
});
