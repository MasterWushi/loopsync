import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, getAction } from "../src/actions/registry.js";
import { probeAction } from "../src/actions/probe.js";
import { driftAction } from "../src/actions/drift.js";
import { verifyAction } from "../src/actions/verify.js";
import { previewAction } from "../src/actions/preview.js";
import { prAction } from "../src/actions/pr.js";
import { startAction, startInputSchema } from "../src/actions/start.js";
import { readReceipt, readTasks } from "../src/state/store.js";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("actions", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-actions-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("registers every primitive exactly once", () => {
    expect(actions.map((action) => action.name)).toEqual([
      "probe",
      "init",
      "update",
      "rollback",
      "start",
      "wave",
      "verify",
      "receipt",
      "judge-report",
      "judge-label",
      "preview",
      "baseline",
      "drift",
      "pr",
      "clean",
      "land",
      "reviews",
      "ci",
      "loops",
      "task",
      "report",
      "stats",
      "profile",
      "config",
      "doctor",
    ]);
    expect(getAction("probe")).toBeDefined();
    expect(getAction("missing")).toBeUndefined();
    for (const action of actions) {
      expect(typeof action.description).toBe("string");
      expect(action.description.length).toBeGreaterThan(0);
    }
  });

  it("probes a non-git Node fixture without throwing", async () => {
    await writeFixture(
      dir,
      "package.json",
      JSON.stringify({ name: "x", scripts: { typecheck: "tsc", test: "vitest run" } })
    );
    const result = await probeAction.handler({}, { repoRoot: dir });
    expect(result.ecosystem).toBe("node");
    expect(result.packageManager).toBe("npm run");
    expect(result.checks.map((check) => check.id)).toEqual(["typecheck", "test"]);
    expect(result.config.present).toBe(false);
    expect(result.git.isRepo).toBe(false);
    expect(result.git.headSha).toBeNull();
  });

  it("runs a drift check through the action", async () => {
    await initRepo(dir);
    await writeFixture(dir, "a.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");

    const result = await driftAction.handler({ target: "main" }, { repoRoot: dir });
    expect(result.status).toBe("clean");
    expect(result.targetRef).toBe("main");
    expect(result.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("writes a passing receipt and updates nothing else for an ad-hoc run", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        verification: {
          tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
        },
      })
    );
    await initRepo(dir);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");

    const result = await verifyAction.handler({ skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(true);
    expect(result.runId).toBe("adhoc");
    expect(result.tier1).toHaveLength(1);
    expect(result.receiptPath).toContain(`receipts/${result.sha}.json`);

    const receipt = await readReceipt(dir, "adhoc", result.sha);
    expect(receipt?.passed).toBe(true);
    expect(receipt?.drift.status).toBe("skipped");
  });

  it("fails verification when a protected path changed", async () => {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        guards: { protectedPaths: ["secret.txt"] },
        verification: {
          tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
        },
      })
    );
    await writeFixture(dir, "secret.txt", "v1\n");
    await initRepo(dir);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    await writeFixture(dir, "secret.txt", "v2\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "change protected path");

    const result = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(false);
    expect(result.guard?.ok).toBe(false);
    expect(result.guard?.violations.join(" ")).toMatch(/Protected path modified: secret.txt/);
  });

  it("reruns a flaky check, records attempts and flaky, and warns near the diff limit", async () => {
    const marker = join(dir, ".flaky-marker");
    const script = [
      "const fs = require('node:fs');",
      `if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0);`,
      `fs.writeFileSync(${JSON.stringify(marker)}, '1'); console.log('failure: boom'); process.exit(1);`,
    ].join("\n");
    await writeFixture(dir, "flaky.cjs", script);
    await writeFixture(dir, ".gitignore", ".flaky-marker\n");
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        guards: { maxDiffLines: 10 },
        verification: {
          tier1: [
            { id: "flaky", cmd: `"${process.execPath}" flaky.cjs`, timeoutSec: 30, required: true },
          ],
        },
      })
    );
    await initRepo(dir);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await writeFixture(dir, "notes.txt", "1\n2\n3\n4\n5\n6\n7\n8\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "eight lines");

    const result = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(true);
    expect(result.tier1[0]).toMatchObject({ passed: true, flaky: true });
    expect(result.warnings).toEqual([expect.stringMatching(/8 of max 10 lines/)]);

    await flushTelemetry();
    const events = (await readFile(telemetryStreamPath(dir, "adhoc", "events"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const check = events.find((event) => event.kind === "verify.check");
    expect(check).toMatchObject({
      checkId: "flaky",
      passed: true,
      flaky: true,
      attempts: [
        expect.objectContaining({ exitCode: 1, passed: false }),
        expect.objectContaining({ exitCode: 0, passed: true }),
      ],
    });
  });

  async function setupQuickRepo(): Promise<string> {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        verification: {
          tier1: [
            {
              id: "unit",
              cmd: "echo FULL-RUN",
              quick: "printf 'QUICK:%s\\n' {changedFiles}",
              timeoutSec: 10,
              required: true,
            },
            { id: "lint", cmd: "true", timeoutSec: 10, required: true },
          ],
        },
      })
    );
    await initRepo(dir);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await writeFixture(dir, "src/a.ts", "a\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "a");
    return baseSha;
  }

  it("records quick mode on results, the receipt, and verify.check telemetry", async () => {
    const baseSha = await setupQuickRepo();
    await writeFixture(dir, "it's here.txt", "untracked\n");

    const result = await verifyAction.handler(
      { baseSha, skipDrift: true, mode: "quick" },
      { repoRoot: dir }
    );
    expect(result.passed).toBe(true);
    expect(result.tier1[0]).toMatchObject({ id: "unit", mode: "quick", changedFileCount: 2 });
    expect(result.tier1[0]?.excerpt).toContain("QUICK:it's here.txt");
    expect(result.tier1[0]?.excerpt).toContain("QUICK:src/a.ts");
    expect(result.tier1[1]).toMatchObject({ id: "lint", mode: "full", fullReason: "no-quick" });
    const receipt = await readReceipt(dir, "adhoc", result.sha);
    expect(receipt?.mode).toBe("quick");
    expect(receipt?.tier1[0]).toMatchObject({ mode: "quick", changedFileCount: 2 });

    await flushTelemetry();
    const events = (await readFile(telemetryStreamPath(dir, "adhoc", "events"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.kind === "verify.check");
    expect(events[0]).toMatchObject({
      checkId: "unit",
      mode: "quick",
      changedFileCount: 2,
      fullReason: null,
    });
    expect(events[1]).toMatchObject({
      checkId: "lint",
      mode: "full",
      changedFileCount: null,
      fullReason: "no-quick",
    });
  });

  it("defaults verify to full, and to quick when LOOPSYNC_WORKER=1", async () => {
    const baseSha = await setupQuickRepo();
    const saved = process.env.LOOPSYNC_WORKER;
    try {
      delete process.env.LOOPSYNC_WORKER;
      const full = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
      expect(full.tier1[0]).toMatchObject({ mode: "full", fullReason: "mode-full" });
      expect(full.tier1[0]?.excerpt).toContain("FULL-RUN");
      expect((await readReceipt(dir, "adhoc", full.sha))?.mode).toBe("full");

      process.env.LOOPSYNC_WORKER = "1";
      const quick = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
      expect(quick.tier1[0]).toMatchObject({ mode: "quick", changedFileCount: 1 });

      const explicit = await verifyAction.handler(
        { baseSha, skipDrift: true, mode: "full" },
        { repoRoot: dir }
      );
      expect(explicit.tier1[0]).toMatchObject({ mode: "full", fullReason: "mode-full" });
    } finally {
      if (saved === undefined) delete process.env.LOOPSYNC_WORKER;
      else process.env.LOOPSYNC_WORKER = saved;
    }
  });

  it("starts a run from an issue with an isolated worktree", async () => {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await writeFixture(
      repo,
      "loopsync.json",
      JSON.stringify({
        verification: {
          tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
        },
      })
    );
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);

    const gh = join(dir, "gh-start.sh");
    await writeFile(
      gh,
      [
        "#!/bin/sh",
        'if [ "$1 $2" = "auth status" ]; then exit 0; fi',
        'if [ "$1 $2" = "repo view" ]; then echo \'{"owner":{"login":"o"},"name":"r","defaultBranchRef":{"name":"main"}}\'; exit 0; fi',
        'if [ "$1 $2" = "issue view" ]; then printf \'{"number":%s,"title":"Add thing","body":"- [ ] First criterion\\\\n- [ ] Second criterion","state":"OPEN","labels":[{"name":"feature"}],"comments":[],"url":"https://github.com/o/r/issues/%s"}\' "$3" "$3"; exit 0; fi',
        "exit 1",
      ].join("\n")
    );
    await chmod(gh, 0o755);

    const previous = process.env.LOOPSYNC_GH_BIN;
    process.env.LOOPSYNC_GH_BIN = gh;
    try {
      const result = await startAction.handler({ issue: 42 }, { repoRoot: repo });
      expect(result.runId).toBe("issue-42");
      expect(result.warnings).toEqual([
        "Bundled skills missing in .agents/skills: loopsync-run, loopsync-spec, loopsync-plan, loopsync-loop, loopsync-review. Run `loopsync init` and commit them so worktree workers can load them.",
      ]);
      expect(result.branch).toBe("loopsync/issue-42");
      expect(result.baseBranch).toBe("main");
      await access(result.worktreePath);

      const spec = await readFile(result.specPath, "utf8");
      expect(spec).toContain("run_id: issue-42");
      expect(spec).toContain("issue_number: 42");
      expect(spec).toContain("criteria_ids: [AC-1, AC-2]");
      expect(spec).toContain("**AC-1** — First criterion");

      const tasks = await readTasks(repo, "issue-42");
      expect(tasks.runId).toBe("issue-42");
      expect(tasks.baseBranch).toBe("main");
      expect(tasks.specSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(tasks.tasks).toHaveLength(1);
      expect(tasks.tasks[0]).toMatchObject({
        id: "T1",
        wave: 0,
        title: "Add thing",
        status: "pending",
        attempts: 0,
      });

      const execution = await readFile(result.executionPath, "utf8");
      expect(execution).toContain("# EXECUTION — issue-42");

      const state = JSON.parse(await readFile(result.statePath, "utf8")) as {
        worktreePath: string;
        status: string;
      };
      expect(state.worktreePath).toBe(result.worktreePath);
      expect(state.status).toBe("initialized");

      const verified = await verifyAction.handler(
        { runId: "issue-42", skipDrift: true },
        { repoRoot: repo }
      );
      expect(verified.passed).toBe(true);
      expect(verified.receiptPath).toContain(`receipts/${verified.sha}.json`);
      expect(await readReceipt(repo, "issue-42", verified.sha)).not.toBeNull();
      const verifiedState = JSON.parse(await readFile(result.statePath, "utf8")) as {
        status: string;
      };
      expect(verifiedState.status).toBe("verified");

      const overridden = await startAction.handler(
        { issue: 43, criteria: ["Only the override", "Still passes"] },
        { repoRoot: repo }
      );
      expect(overridden.runId).toBe("issue-43");
      expect(overridden.branch).toBe("loopsync/issue-43");
      expect(overridden.title).toBe("Add thing");
      const overriddenSpec = await readFile(overridden.specPath, "utf8");
      expect(overriddenSpec).toContain("**AC-1** — Only the override");
      expect(overriddenSpec).toContain("**AC-2** — Still passes");
      expect(overriddenSpec).not.toContain("**AC-1** — First criterion");
    } finally {
      if (previous === undefined) {
        delete process.env.LOOPSYNC_GH_BIN;
      } else {
        process.env.LOOPSYNC_GH_BIN = previous;
      }
    }
  });

  it("starts a prompt run without GitHub and seeds the request in SPEC.md", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");

    const result = await startAction.handler(
      {
        prompt: "Add a --json flag to the status command\nKeep the text output.",
        title: "Add JSON flag",
        criteria: ["status --json prints JSON", "Docs mention the flag"],
      },
      { repoRoot: repo }
    );

    expect(result.runId).toBe("task-add-json-flag");
    expect(result.title).toBe("Add JSON flag");
    expect(result.issue).toBeUndefined();
    expect(result.branch).toBe("loopsync/task-add-json-flag");
    expect(result.baseBranch).toBe("main");
    await access(result.worktreePath);

    const spec = await readFile(result.specPath, "utf8");
    expect(spec).toContain("run_id: task-add-json-flag");
    expect(spec).not.toContain("issue_number:");
    expect(spec).toContain("Request: Add JSON flag");
    expect(spec).toContain("## Context");
    expect(spec).toContain("Add a --json flag to the status command");
    expect(spec).toContain("**AC-1** — status --json prints JSON");
    expect(spec).toContain("**AC-2** — Docs mention the flag");

    const tasks = await readTasks(repo, "task-add-json-flag");
    expect(tasks.tasks[0]?.title).toBe("Add JSON flag");
    const state = JSON.parse(await readFile(result.statePath, "utf8")) as Record<string, unknown>;
    expect(state).not.toHaveProperty("issueNumber");

    const again = await startAction.handler(
      { prompt: "Add a --json flag", title: "Add JSON flag" },
      { repoRoot: repo }
    );
    expect(again.runId).toBe("task-add-json-flag-2");
    expect(again.branch).toBe("loopsync/task-add-json-flag-2");
  });

  it("branches from the local base when it has unpushed commits", async () => {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);
    await writeFixture(repo, "local.txt", "local\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "local only");
    const localSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const originSha = (await git(repo, ["rev-parse", "origin/main"])).trim();
    expect(originSha).not.toBe(localSha);

    const result = await startAction.handler(
      { prompt: "Use the local base", title: "Use the local base" },
      { repoRoot: repo }
    );

    expect(result.baseSha).toBe(localSha);
    expect((result.warnings ?? []).join("\n")).toContain(
      "Base main has 1 commits not on origin/main; a PR from this run will include them."
    );
    expect(await readFile(join(result.worktreePath, "local.txt"), "utf8")).toBe("local\n");
    const state = JSON.parse(await readFile(result.statePath, "utf8")) as { baseSha: string };
    expect(state.baseSha).toBe(localSha);
  });

  it("branches from the local base silently when it equals origin", async () => {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);
    const sha = (await git(repo, ["rev-parse", "HEAD"])).trim();

    const result = await startAction.handler(
      { prompt: "Equal base", title: "Equal base" },
      { repoRoot: repo }
    );

    expect(result.baseSha).toBe(sha);
    expect((result.warnings ?? []).some((warning) => warning.startsWith("Base main"))).toBe(false);
  });

  it("uses origin and warns when the local base diverged from it", async () => {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);

    await writeFixture(repo, "local.txt", "local\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "local only");
    await git(repo, ["checkout", "-b", "other", baseSha]);
    await writeFixture(repo, "remote.txt", "remote\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "remote only");
    await git(repo, ["push", "origin", "other:main"]);
    await git(repo, ["checkout", "main"]);
    await git(repo, ["fetch", "origin"]);
    const remoteSha = (await git(repo, ["rev-parse", "origin/main"])).trim();

    const result = await startAction.handler(
      { prompt: "Diverged base", title: "Diverged base" },
      { repoRoot: repo }
    );

    expect(result.baseSha).toBe(remoteSha);
    expect((result.warnings ?? []).join("\n")).toContain(
      "Local main has diverged from origin/main; branching from origin/main."
    );
    expect(await readFile(join(result.worktreePath, "remote.txt"), "utf8")).toBe("remote\n");
    await expect(access(join(result.worktreePath, "local.txt"))).rejects.toThrow();
  });

  it("branches from the local base when there is no remote", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    const localSha = (await git(repo, ["rev-parse", "HEAD"])).trim();

    const result = await startAction.handler(
      { prompt: "No remote", title: "No remote" },
      { repoRoot: repo }
    );

    expect(result.baseSha).toBe(localSha);
    expect((result.warnings ?? []).some((warning) => warning.startsWith("Base main"))).toBe(false);
    expect(await readFile(join(result.worktreePath, "README.md"), "utf8")).toBe("hello\n");
  });

  it("derives the prompt title and run id, and keeps explicit run ids strict", async () => {
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");

    const longLine = "x".repeat(100);
    const derived = await startAction.handler(
      { prompt: `${longLine}\nsecond line` },
      { repoRoot: repo }
    );
    expect(derived.title).toBe("x".repeat(72));
    expect(derived.runId).toBe(`task-${"x".repeat(40)}`);
    expect(derived.branch).toBe(`loopsync/task-${"x".repeat(40)}`);

    const explicit = await startAction.handler(
      { prompt: "Fix login", runId: "fixed" },
      { repoRoot: repo }
    );
    expect(explicit.runId).toBe("fixed");
    expect(explicit.branch).toBe("loopsync/fixed");
    await expect(
      startAction.handler({ prompt: "Fix login again", runId: "fixed" }, { repoRoot: repo })
    ).rejects.toThrow(/already exists/);
  });

  it("requires exactly one of issue or prompt", async () => {
    await expect(startAction.handler({}, { repoRoot: dir })).rejects.toThrow(
      /requires one of/
    );
    await expect(
      startAction.handler({ issue: 1, prompt: "x" }, { repoRoot: dir })
    ).rejects.toThrow(/not both/);
    expect(startInputSchema.shape.prompt).toBeDefined();
    expect(startInputSchema.shape.criteria).toBeDefined();
  });

  it("refuses to open a PR without a passing receipt", async () => {
    await initRepo(dir);
    await writeFixture(dir, "a.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");

    await expect(prAction.handler({}, { repoRoot: dir })).rejects.toThrow(
      /No passing verification receipt/
    );
  });

  it("errors clearly when preview runs without tier 2 configuration", async () => {
    await expect(previewAction.handler({}, { repoRoot: dir })).rejects.toThrow(
      /Tier 2 is not configured/
    );
  });
});
