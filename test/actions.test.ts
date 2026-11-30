import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actions, getAction } from "../src/actions/registry.js";
import { probeAction } from "../src/actions/probe.js";
import { driftAction } from "../src/actions/drift.js";
import { verifyAction } from "../src/actions/verify.js";
import { previewAction } from "../src/actions/preview.js";
import { prAction } from "../src/actions/pr.js";
import { startAction } from "../src/actions/start.js";
import { readReceipt, readTasks } from "../src/state/store.js";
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
      "start",
      "wave",
      "verify",
      "receipt",
      "judge-report",
      "preview",
      "baseline",
      "drift",
      "pr",
      "reviews",
      "ci",
      "loops",
      "task",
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
        'if [ "$1 $2" = "issue view" ]; then printf \'%s\\n\' \'{"number":42,"title":"Add thing","body":"- [ ] First criterion\\n- [ ] Second criterion","state":"OPEN","labels":[{"name":"feature"}],"comments":[],"url":"https://github.com/o/r/issues/42"}\'; exit 0; fi',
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
        "Bundled skills missing in .agents/skills: loopsync-spec, loopsync-plan, loopsync-loop, loopsync-review. Run `loopsync init` and commit them so worktree workers can load them.",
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
    } finally {
      if (previous === undefined) {
        delete process.env.LOOPSYNC_GH_BIN;
      } else {
        process.env.LOOPSYNC_GH_BIN = previous;
      }
    }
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
