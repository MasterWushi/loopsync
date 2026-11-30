import { execFile } from "node:child_process";
import { cp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reportAction, reportInputSchema } from "../src/actions/report.js";
import { statsAction, statsInputSchema } from "../src/actions/stats.js";
import { buildStats } from "../src/telemetry/analysis/index.js";
import { registryPath } from "../src/telemetry/registry.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "telemetry");
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = join(REPO_ROOT, "src", "bin", "loopsync.ts");

const tempDirs: string[] = [];
let savedHome: string | undefined;

async function tempDir(prefix: string): Promise<string> {
  const dir = await realpath(await makeTempDir(prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeRegistry(roots: string[]): Promise<void> {
  const ts = "2026-11-01T00:00:00.000Z";
  await writeFile(
    registryPath(),
    `${JSON.stringify({
      schema: 1,
      repos: roots.map((root) => ({ root, firstSeen: ts, lastSeen: ts })),
    })}\n`,
    "utf8"
  );
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify({ schema: 1, ...record })}\n`;
}

/** A git repo with one telemetry run `shared` (one task, passed first try, landed). */
async function repoWithSharedRun(
  prefix: string,
  options: { ts: string; costUsd: number; revertLanded?: boolean }
): Promise<{ root: string; landed: string }> {
  const root = await tempDir(prefix);
  await initRepo(root);
  await writeFixture(root, ".gitignore", ".loopsync/\n");
  await writeFixture(root, "a.txt", "one\n");
  await git(root, ["add", "."]);
  await gitCommit(root, "base");
  await writeFixture(root, "a.txt", "two\n");
  await git(root, ["add", "."]);
  await gitCommit(root, "landed change");
  const landed = (await git(root, ["rev-parse", "HEAD"])).trim();
  if (options.revertLanded) {
    await git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "revert", "--no-edit", landed]);
  }
  const runId = "shared";
  await writeFixture(
    root,
    `.loopsync/telemetry/${runId}/events.jsonl`,
    line({ ts: options.ts, runId, kind: "attempt.start", taskId: "T1", attempt: 1, wave: 0 }) +
      line({
        ts: options.ts,
        runId,
        kind: "attempt.end",
        taskId: "T1",
        attempt: 1,
        wave: 0,
        outcome: "passed",
      })
  );
  await writeFixture(
    root,
    `.loopsync/telemetry/${runId}/attempts.jsonl`,
    line({
      ts: options.ts,
      runId,
      kind: "attempt.metrics",
      taskId: "T1",
      attempt: 1,
      wave: 0,
      totalCostUsd: options.costUsd,
      numTurns: 3,
    })
  );
  await writeFixture(
    root,
    `.loopsync/telemetry/${runId}/outcomes.jsonl`,
    line({ ts: options.ts, runId, kind: "land", landedSha: landed, baseBranch: "main" })
  );
  return { root, landed };
}

beforeEach(async () => {
  savedHome = process.env.LOOPSYNC_HOME;
  process.env.LOOPSYNC_HOME = await tempDir("loopsync-cross-home-");
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.LOOPSYNC_HOME;
  else process.env.LOOPSYNC_HOME = savedHome;
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

describe("stats scope all", () => {
  it("aggregates registered repos, counts a shared runId twice, and lists missing repos", async () => {
    const a = await repoWithSharedRun("loopsync-cross-a-", {
      ts: "2026-11-02T00:00:00.000Z",
      costUsd: 1,
      revertLanded: true,
    });
    const b = await repoWithSharedRun("loopsync-cross-b-", {
      ts: "2026-11-03T00:00:00.000Z",
      costUsd: 2,
    });
    const gone = await tempDir("loopsync-cross-gone-");
    await rm(gone, { recursive: true, force: true });
    const noTelemetry = await tempDir("loopsync-cross-empty-");
    await writeRegistry([a.root, gone, b.root, noTelemetry]);

    const result = await statsAction.handler(statsInputSchema.parse({ scope: "all" }), {
      repoRoot: a.root,
    });
    expect(result.runs).toBe(2);
    expect(result.runIds).toEqual(["shared", "shared"]);
    expect(result.tasks).toBe(2);
    expect(result.passAt1).toBe(1);
    expect(result.totalCostUsd).toBe(3);
    expect(result.landed).toBe(2);
    expect(result.reverted).toBe(1);
    expect(result.missingRepos).toEqual([gone, noTelemetry]);
    expect(result.repos).toEqual([
      { root: a.root, runs: 1, passAt1: 1, costUsd: 1, landed: 1, reverted: 1 },
      { root: b.root, runs: 1, passAt1: 1, costUsd: 2, landed: 1, reverted: 0 },
    ]);
    expect(result.newlyReverted).toHaveLength(1);
    expect(result.newlyReverted[0]).toMatchObject({
      repoRoot: a.root,
      runId: "shared",
      landedSha: a.landed,
    });
    expect(result.markdown).toContain("| Repo | Runs | pass@1 | Cost | Landed | Reverted |");
    expect(result.markdown).toContain(`| ${a.root} | 1 | 100.0% | $1.0000 | 1 | 1 |`);
    expect(result.markdown).toContain(`Missing repos: ${gone}, ${noTelemetry}`);

    // The reverted outcome lands in repo A's telemetry only.
    const outcomesA = await readFile(
      join(a.root, ".loopsync/telemetry/shared/outcomes.jsonl"),
      "utf8"
    );
    expect(outcomesA).toContain('"kind":"reverted"');
    const outcomesB = await readFile(
      join(b.root, ".loopsync/telemetry/shared/outcomes.jsonl"),
      "utf8"
    );
    expect(outcomesB).not.toContain('"kind":"reverted"');

    // A second call writes nothing new but still counts the revert.
    const again = await statsAction.handler(statsInputSchema.parse({ scope: "all" }), {
      repoRoot: a.root,
    });
    expect(again.reverted).toBe(1);
    expect(again.newlyReverted).toEqual([]);
  });

  it("applies since and limit across all repos", async () => {
    const a = await repoWithSharedRun("loopsync-cross-a-", {
      ts: "2026-11-02T00:00:00.000Z",
      costUsd: 1,
    });
    const b = await repoWithSharedRun("loopsync-cross-b-", {
      ts: "2026-11-03T00:00:00.000Z",
      costUsd: 2,
    });
    await writeRegistry([a.root, b.root]);

    const limited = await statsAction.handler(
      statsInputSchema.parse({ scope: "all", limit: 1 }),
      { repoRoot: a.root }
    );
    expect(limited.runs).toBe(1);
    expect(limited.totalCostUsd).toBe(2);
    expect(limited.repos?.map((r) => r.runs)).toEqual([0, 1]);

    const since = await statsAction.handler(
      statsInputSchema.parse({ scope: "all", since: "2026-11-02T12:00:00Z" }),
      { repoRoot: a.root }
    );
    expect(since.runs).toBe(1);
    expect(since.repos?.find((r) => r.root === b.root)?.runs).toBe(1);
  });

  it("keeps the default repo scope unchanged", async () => {
    const repo = await tempDir("loopsync-cross-default-");
    await cp(FIXTURES, join(repo, ".loopsync", "telemetry"), { recursive: true });
    const other = await repoWithSharedRun("loopsync-cross-other-", {
      ts: "2026-11-02T00:00:00.000Z",
      costUsd: 5,
    });
    await writeRegistry([repo, other.root]);

    const input = statsInputSchema.parse({});
    expect(input).toEqual({});
    const result = await statsAction.handler(input, { repoRoot: repo });
    const direct = await buildStats(repo);
    expect(result).not.toHaveProperty("repos");
    expect(result).not.toHaveProperty("missingRepos");
    const { markdown, ...rest } = result;
    expect(rest).toEqual(direct);
    expect(result.runs).toBe(3);
    expect(result.totalCostUsd).toBe(3);
    expect(markdown).not.toContain("| Repo |");

    const explicit = await statsAction.handler(statsInputSchema.parse({ scope: "repo" }), {
      repoRoot: repo,
    });
    expect(explicit).toEqual(result);
    expect(statsInputSchema.safeParse({ scope: "other" }).success).toBe(false);
  });

  it("CLI accepts --scope all", async () => {
    const a = await repoWithSharedRun("loopsync-cross-a-", {
      ts: "2026-11-02T00:00:00.000Z",
      costUsd: 1,
    });
    await writeRegistry([a.root]);
    const { stdout } = await execFileAsync(
      process.execPath,
      [TSX, CLI, "stats", "--scope", "all", "--json"],
      { env: { ...process.env, LOOPSYNC_REPO_ROOT: a.root, LOOPSYNC_WORKER: "1" } }
    );
    const json = JSON.parse(stdout) as { runs: number; repos: Array<{ root: string }> };
    expect(json.runs).toBe(1);
    expect(json.repos.map((r) => r.root)).toEqual([a.root]);
  }, 30_000);
});

describe("report repo param", () => {
  it("reports a run in another registered repo", async () => {
    const here = await tempDir("loopsync-cross-here-");
    const other = await repoWithSharedRun("loopsync-cross-other-", {
      ts: "2026-11-02T00:00:00.000Z",
      costUsd: 4,
    });
    await writeRegistry([other.root]);
    const result = await reportAction.handler(
      reportInputSchema.parse({ runId: "shared", repo: other.root }),
      { repoRoot: here }
    );
    expect(result.runId).toBe("shared");
    expect(result.totals.costUsd).toBe(4);
  });

  it("rejects an unregistered repo with a clear error", async () => {
    const here = await tempDir("loopsync-cross-here-");
    const unregistered = await tempDir("loopsync-cross-unreg-");
    await writeRegistry([]);
    await expect(
      reportAction.handler(reportInputSchema.parse({ runId: "shared", repo: unregistered }), {
        repoRoot: here,
      })
    ).rejects.toThrow(`Repo ${unregistered} is not registered`);
  });

  it("rejects a relative repo path", () => {
    expect(reportInputSchema.safeParse({ runId: "x", repo: "relative/path" }).success).toBe(false);
  });
});
