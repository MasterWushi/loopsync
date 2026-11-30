import { access } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { baselineAction } from "../src/actions/baseline.js";
import { verifyAction } from "../src/actions/verify.js";
import { readReceipt, renderReceiptMarkdown } from "../src/state/store.js";
import {
  extractFailureSignatures,
  isCoveredByBaseline,
  normalizeFailureLine,
  readBaselineFile,
  resolveBaselinePath,
  type BaselineFile,
} from "../src/verify/baseline.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

function checkScript(position: string, duration: string): string {
  return [
    `console.error("Error: known bug at " + process.cwd() + "/src/a.ts:${position} after ${duration}");`,
    "process.exit(1);",
    "",
  ].join("\n");
}

function loopsyncConfig(): string {
  return JSON.stringify({
    verification: {
      tier1: [{ id: "unit", cmd: `"${process.execPath}" check.js`, timeoutSec: 30, required: true }],
    },
  });
}

describe("baseline signatures", () => {
  it("normalizes worktree paths, line:col, durations and timestamps", () => {
    const first =
      "Error: boom at /tmp/worktree-a/src/foo.ts:12:5 after 120ms at 2025-01-01T00:00:00.000Z";
    const second =
      "Error: boom at /tmp/worktree-b/src/foo.ts:99:7 after 2.5s at 2026-11-29T12:34:56.000Z";

    expect(normalizeFailureLine(first, "/tmp/worktree-a")).toBe(
      normalizeFailureLine(second, "/tmp/worktree-b")
    );

    const normalized = normalizeFailureLine(first, "/tmp/worktree-a");
    expect(normalized).toContain("<WORKTREE>");
    expect(normalized).toContain(":<LOC>");
    expect(normalized).toContain("<DURATION>");
    expect(normalized).toContain("<TIMESTAMP>");
    expect(normalized).not.toMatch(/120ms|12:5|2025-01-01/);
  });

  it("keeps only failure-marker lines, de-duplicated and sorted", () => {
    const log = [
      "Error: second",
      "info: everything is fine",
      "Error: first",
      "Error: first",
      "FAIL src/example.test.ts",
      "✗ broken assertion",
    ].join("\n");

    expect(extractFailureSignatures(log, "/tmp/worktree")).toEqual([
      "Error: first",
      "Error: second",
      "FAIL src/example.test.ts",
      "✗ broken assertion",
    ]);
  });

  it("resolves the default and configured baseline paths", () => {
    expect(resolveBaselinePath("/repo")).toBe("/repo/.loopsync/baseline.json");
    expect(resolveBaselinePath("/repo", "artifacts/baseline.json")).toBe(
      "/repo/artifacts/baseline.json"
    );
  });
});

describe("baseline subtraction", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-baseline-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("covers an identical failure hash but not a different one", async () => {
    const baseline: BaselineFile = {
      version: 1,
      baseSha: "base",
      createdAt: "2025-01-01T00:00:00.000Z",
      checks: { unit: { exitCode: 1, failureHash: "hash-a", signatures: [] } },
    };
    const missingLog = join(dir, "missing.log");

    await expect(
      isCoveredByBaseline(
        { id: "unit", passed: false, failureHash: "hash-a", fullLogPath: missingLog },
        baseline,
        dir
      )
    ).resolves.toBe(true);
    await expect(
      isCoveredByBaseline(
        { id: "unit", passed: false, failureHash: "hash-b", fullLogPath: missingLog },
        baseline,
        dir
      )
    ).resolves.toBe(false);
    await expect(
      isCoveredByBaseline({ id: "unit", passed: true, failureHash: "hash-a", fullLogPath: missingLog }, baseline, dir)
    ).resolves.toBe(false);
    await expect(
      isCoveredByBaseline(
        { id: "other", passed: false, failureHash: "hash-a", fullLogPath: missingLog },
        baseline,
        dir
      )
    ).resolves.toBe(false);

    const basePassed: BaselineFile = {
      ...baseline,
      checks: { unit: { exitCode: 0, failureHash: "hash-a", signatures: [] } },
    };
    await expect(
      isCoveredByBaseline(
        { id: "unit", passed: false, failureHash: "hash-a", fullLogPath: missingLog },
        basePassed,
        dir
      )
    ).resolves.toBe(false);
  });

  it("records a base baseline and subtracts only old signatures in verify", async () => {
    await initRepo(dir);
    await writeFixture(dir, "loopsync.json", loopsyncConfig());
    await writeFixture(dir, "check.js", checkScript("10:5", "120ms"));
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    const baselineResult = await baselineAction.handler({}, { repoRoot: dir });
    expect(baselineResult.baseRef).toBe("main");
    expect(baselineResult.baseSha).toBe(baseSha);
    expect(baselineResult.checks).toEqual([
      { id: "unit", exitCode: 1, passed: false, signatures: 1 },
    ]);

    const baselinePath = join(dir, ".loopsync", "baseline.json");
    const baseline = await readBaselineFile(baselinePath);
    expect(baseline?.version).toBe(1);
    expect(baseline?.baseSha).toBe(baseSha);
    expect(baseline?.checks.unit.exitCode).toBe(1);
    expect(baseline?.checks.unit.signatures).toHaveLength(1);
    expect(baseline?.checks.unit.signatures[0]).toContain("<WORKTREE>");
    expect(baseline?.checks.unit.signatures[0]).toContain(":<LOC>");
    expect(baseline?.checks.unit.signatures[0]).toContain("<DURATION>");

    const worktreePath = join(dir, ".loopsync", "worktrees", `baseline-${baseSha.slice(0, 7)}`);
    await expect(access(worktreePath)).rejects.toThrow();
    expect(await git(dir, ["worktree", "list", "--porcelain"])).not.toContain(
      join(".loopsync", "worktrees", "baseline-")
    );

    await writeFixture(dir, "check.js", checkScript("99:7", "2.5s"));
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "head");

    const result = await verifyAction.handler({ skipDrift: true }, { repoRoot: dir });
    expect(result.tier1[0].passed).toBe(false);
    expect(result.tier1[0].passedWithBaseline).toBe(true);
    expect(result.tier1[0].failureHash).not.toBe(baseline?.checks.unit.failureHash);
    expect(result.passed).toBe(true);

    const receipt = await readReceipt(dir, "adhoc", result.sha);
    expect(receipt?.passed).toBe(true);
    expect(receipt?.tier1[0].passedWithBaseline).toBe(true);
    expect(renderReceiptMarkdown(receipt!)).toContain("| pass (baseline) |");

    await writeFixture(
      dir,
      "check.js",
      [
        `console.error("Error: known bug at " + process.cwd() + "/src/a.ts:99:7 after 2.5s");`,
        `console.error("Error: brand new bug");`,
        "process.exit(1);",
        "",
      ].join("\n")
    );
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "new failure");

    const failing = await verifyAction.handler({ skipDrift: true }, { repoRoot: dir });
    expect(failing.tier1[0].passed).toBe(false);
    expect(failing.tier1[0].passedWithBaseline).toBe(false);
    expect(failing.passed).toBe(false);
  });
});
