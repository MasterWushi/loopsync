import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ciAction } from "../src/actions/ci.js";
import { reviewsAction } from "../src/actions/reviews.js";
import {
  classifyCiFailure,
  fetchReviewThreads,
  INFRA_FAILURE_PATTERNS,
} from "../src/git/github-feedback.js";
import {
  logsDir,
  readRunState,
  statePath,
  writeFileAtomic,
  writeRunState,
} from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("reviews and CI feedback", () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-feedback-");
    savedEnv.LOOPSYNC_GH_BIN = process.env.LOOPSYNC_GH_BIN;
    savedEnv.GH_LOG = process.env.GH_LOG;
  });

  afterEach(async () => {
    for (const key of ["LOOPSYNC_GH_BIN", "GH_LOG"] as const) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    await removeTempDir(dir);
  });

  async function fakeGh(name: string, body: string): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  }

  const secret = `ghp_${"Q".repeat(24)}`;
  const longBody = `first line\n${secret}\n${"x".repeat(9000)}\nSO-LONG-END`;

  const page1 = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: true, endCursor: "page2" },
            nodes: [
              {
                id: "t1-open",
                isResolved: false,
                isOutdated: false,
                path: "src/a.ts",
                line: 12,
                comments: {
                  nodes: [
                    {
                      author: { login: "alice" },
                      body: longBody,
                      url: "https://example.test/thread/1",
                      createdAt: "2026-11-29T00:00:00Z",
                    },
                    {
                      author: null,
                      body: "short reply",
                      url: "https://example.test/thread/2",
                      createdAt: "2026-11-29T00:00:01Z",
                    },
                  ],
                },
              },
              {
                id: "t1-resolved",
                isResolved: true,
                isOutdated: false,
                path: "src/b.ts",
                line: 3,
                comments: { nodes: [{ author: { login: "bob" }, body: "resolved-only-body" }] },
              },
            ],
          },
        },
      },
    },
  };

  const page2 = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "t2-outdated",
                isResolved: false,
                isOutdated: true,
                path: "src/c.ts",
                line: 7,
                comments: { nodes: [{ author: { login: "carol" }, body: "outdated-only-body" }] },
              },
              {
                id: "t2-open",
                isResolved: false,
                isOutdated: false,
                path: "src/d.ts",
                line: null,
                comments: { nodes: [] },
              },
            ],
          },
        },
      },
    },
  };

  async function reviewsFakeGh(): Promise<{ gh: string; logPath: string }> {
    const page1Path = await writeFixture(dir, "page1.json", JSON.stringify(page1));
    const page2Path = await writeFixture(dir, "page2.json", JSON.stringify(page2));
    const logPath = join(dir, "gh-reviews.log");
    const gh = await fakeGh(
      "gh-reviews.sh",
      [
        'if [ "$1 $2" = "auth status" ]; then exit 0; fi',
        `if [ "$1 $2" = "repo view" ]; then echo '{"owner":{"login":"o"},"name":"r","defaultBranchRef":{"name":"main"}}'; exit 0; fi`,
        'if [ "$1 $2" = "api graphql" ]; then',
        '  if [ -n "$GH_LOG" ]; then printf "%s\\n" "$*" >> "$GH_LOG"; fi',
        '  case "$*" in',
        `    *cursor=page2*) cat '${page2Path}' ;;`,
        `    *) cat '${page1Path}' ;;`,
        "  esac",
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n")
    );
    return { gh, logPath };
  }

  it("pages through review threads with cursor and a string-safe integer variable", async () => {
    const { gh, logPath } = await reviewsFakeGh();
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = logPath;

    const threads = await fetchReviewThreads(dir, { owner: "o", name: "r", pr: 9 });
    expect(threads.map((thread) => thread.id)).toEqual([
      "t1-open",
      "t1-resolved",
      "t2-outdated",
      "t2-open",
    ]);
    expect(threads[0]?.comments[1]?.author).toBe("unknown");

    const log = await readFile(logPath, "utf8");
    expect(log).toContain("-F pr=9");
    expect(log).not.toContain("-f pr=");
    expect(log).toContain("cursor=page2");
  });

  it("passes the integer PR variable as its own -F argument", async () => {
    const pagePath = await writeFixture(dir, "one-page.json", JSON.stringify(page2));
    const logPath = join(dir, "gh-argv.log");
    const gh = await fakeGh(
      "gh-argv.sh",
      [
        'if [ "$1 $2" = "api graphql" ]; then',
        '  for arg in "$@"; do printf "%s\\n" "$arg" >> "$GH_LOG"; done',
        `  cat '${pagePath}'`,
        "  exit 0",
        "fi",
        "exit 1",
      ].join("\n")
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = logPath;

    await fetchReviewThreads(dir, { owner: "o", name: "r", pr: 17 });

    const args = (await readFile(logPath, "utf8")).split("\n");
    const flagIndex = args.indexOf("-F");
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(args[flagIndex + 1]).toBe("pr=17");
    expect(args.some((arg, index) => arg === "-f" && args[index + 1] === "pr=17")).toBe(false);
  });

  it("filters resolved and outdated threads, redacts bodies, and truncates loudly", async () => {
    const { gh, logPath } = await reviewsFakeGh();
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = logPath;
    await writeRunState(dir, "run-1", {
      runId: "run-1",
      prNumber: 5,
      worktreePath: dir,
    });

    const result = await reviewsAction.handler({ runId: "run-1" }, { repoRoot: dir });
    expect(result.pr).toBe(5);
    expect(result.fetchedThreads).toBe(4);
    expect(result.threads.map((thread) => thread.id)).toEqual(["t1-open", "t2-open"]);

    const firstBody = result.threads[0]?.comments[0]?.body ?? "";
    expect(firstBody).toContain("[REDACTED:github-token]");
    expect(firstBody).not.toContain(secret);
    expect(firstBody).toContain("[... TRUNCATED");
    expect(firstBody.endsWith("SO-LONG-END")).toBe(true);
    expect(result.threads[0]?.comments[0]?.truncated).toBe(true);

    const saved = JSON.parse(await readFile(result.reviewsPath, "utf8")) as {
      threads: Array<{ id: string; comments: Array<{ body: string }> }>;
    };
    expect(saved.threads.map((thread) => thread.id)).toEqual(["t1-open", "t2-open"]);
    expect(saved.threads[0]?.comments[0]?.body).toContain("SO-LONG-END");
    expect(saved.threads[0]?.comments[0]?.body.length).toBeGreaterThan(4000);
    expect(saved.threads[0]?.comments[0]?.body).not.toContain(secret);
    expect(JSON.stringify(saved)).not.toContain("resolved-only-body");
    expect(JSON.stringify(saved)).not.toContain("outdated-only-body");
  });

  it("parses old state files without ciReruns", async () => {
    await writeFileAtomic(
      statePath(dir, "run-old"),
      JSON.stringify({ runId: "run-old", status: "initialized" })
    );
    const state = await readRunState(dir, "run-old");
    expect(state.ciReruns).toEqual([]);
    expect(state.prNumber).toBeUndefined();
  });

  const INFRA_SAMPLES: Record<string, string> = {
    "runner-lost": "The self-hosted runner lost communication with the server.",
    "shutdown-signal": "Runner received a shutdown signal.",
    econnreset: "npm ERR! network read ECONNRESET",
    etimedout: "connect ETIMEDOUT 140.82.112.3:443",
    "http-5xx": "npm ERR! 503 Service Unavailable",
    "rate-limit": "API rate limit exceeded for installation.",
    "no-space": "write failed: No space left on device",
    canceled: "##[error]The operation was canceled.",
  };

  it("covers every exported infra pattern with a sample", () => {
    expect(Object.keys(INFRA_SAMPLES).sort()).toEqual(
      INFRA_FAILURE_PATTERNS.map((entry) => entry.id).sort()
    );
  });

  for (const { id, pattern } of INFRA_FAILURE_PATTERNS) {
    it(`classifies ${id} as infra`, () => {
      const sample = INFRA_SAMPLES[id];
      expect(sample).toBeDefined();
      expect(pattern.test(sample as string)).toBe(true);
      expect(classifyCiFailure(sample as string)).toBe("infra");
    });
  }

  it("classifies a normal test failure as code", () => {
    const log = [
      "FAIL src/math.test.ts",
      "  ● adds numbers",
      "    Expected: 2",
      "    Received: 3",
      "",
      "Tests: 1 failed, 2 passed",
    ].join("\n");
    expect(classifyCiFailure(log)).toBe("code");
  });

  it("classifies a canceled run with test output as code", () => {
    const log = "The operation was canceled.\nFAIL src/a.test.ts\nTests: 1 failed";
    expect(classifyCiFailure(log)).toBe("code");
  });

  it("filters CI runs by headSha, spills logs, and reruns infra only once", async () => {
    await initRepo(dir);
    await writeFixture(dir, "README.md", "hello\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await writeRunState(dir, "run-ci", { runId: "run-ci", worktreePath: dir });

    const rawLog = `${"y".repeat(9000)}\nECONNRESET\n`;
    const logFile = await writeFixture(dir, "fake-ci.log", rawLog);
    const runsFile = await writeFixture(
      dir,
      "runs.json",
      JSON.stringify([
        {
          databaseId: 101,
          name: "tests",
          status: "completed",
          conclusion: "failure",
          headSha,
          url: "https://example.test/runs/101",
        },
        {
          databaseId: 102,
          name: "tests",
          status: "completed",
          conclusion: "failure",
          headSha: "deadbeef",
          url: "https://example.test/runs/102",
        },
        {
          databaseId: 103,
          name: "docs",
          status: "completed",
          conclusion: "success",
          headSha,
          url: "https://example.test/runs/103",
        },
      ])
    );
    const ghLog = join(dir, "gh-ci.log");
    const gh = await fakeGh(
      "gh-ci.sh",
      [
        'if [ -n "$GH_LOG" ]; then printf "%s\\n" "$*" >> "$GH_LOG"; fi',
        'case "$1 $2" in',
        `  "run list") cat '${runsFile}'; exit 0 ;;`,
        `  "run view") cat '${logFile}'; exit 0 ;;`,
        '  "run rerun") exit 0 ;;',
        "esac",
        "exit 1",
      ].join("\n")
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = ghLog;

    const first = await ciAction.handler({ runId: "run-ci" }, { repoRoot: dir });
    expect(first.branch).toBe("main");
    expect(first.headSha).toBe(headSha);
    expect(first.runs.map((run) => run.databaseId)).toEqual([101]);
    expect(first.runs[0]?.classification).toBe("infra");
    expect(first.reruns).toEqual([]);

    const run = first.runs[0];
    expect(run?.truncated).toBe(true);
    expect(run?.excerpt).toContain("[... TRUNCATED");
    expect(run?.excerpt).toContain("full log saved to");
    expect(run?.excerpt.endsWith("ECONNRESET\n")).toBe(true);
    expect(run?.logPath).toBe(join(logsDir(dir, "run-ci"), "ci-101.log"));
    const spilled = await readFile(run?.logPath as string, "utf8");
    expect(spilled).toHaveLength(rawLog.length);
    expect(spilled.endsWith("ECONNRESET\n")).toBe(true);

    const rerunOnly = await ciAction.handler(
      { runId: "run-ci", rerunInfra: true },
      { repoRoot: dir }
    );
    expect(rerunOnly.reruns).toEqual([{ databaseId: 101, status: "rerun" }]);
    expect((await readRunState(dir, "run-ci")).ciReruns).toHaveLength(1);

    const second = await ciAction.handler(
      { runId: "run-ci", rerunInfra: true },
      { repoRoot: dir }
    );
    expect(second.reruns).toEqual([
      { databaseId: 101, status: "skipped", reason: "already rerun" },
    ]);
    expect((await readRunState(dir, "run-ci")).ciReruns).toHaveLength(1);

    const log = await readFile(ghLog, "utf8");
    expect(log).toContain("run list --branch main");
    expect(log).toContain("run view 101 --log-failed");
    expect(log.split("run rerun 101 --failed").length - 1).toBe(1);
  });

  it("labels the Tier 3 eval log with the final CI outcome", async () => {
    await initRepo(dir);
    await writeFixture(dir, "README.md", "hello\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await writeRunState(dir, "run-label", { runId: "run-label", worktreePath: dir });

    const evalLog = await writeFixture(
      dir,
      ".loopsync/judge-eval.jsonl",
      `${JSON.stringify({
        timestamp: "2026-01-01T00:00:00.000Z",
        runId: "run-label",
        commitSha: headSha,
        mode: "shadow",
        model: "judge-small",
        judgeVerdict: "pass",
        confidence: 0.9,
        latencyMs: 10,
        estimatedCostUsd: 0,
        tier1Outcome: "pass",
        ciOutcome: null,
        humanPrOutcome: null,
      })}\n`
    );
    const runsPath = join(dir, "label-runs.json");
    await writeFixture(
      dir,
      "label-runs.json",
      JSON.stringify([
        {
          databaseId: 201,
          name: "tests",
          status: "completed",
          conclusion: "success",
          headSha,
          url: "https://example.test/runs/201",
        },
      ])
    );
    const gh = await fakeGh(
      "gh-label.sh",
      [
        `if [ "$1 $2" = "run list" ]; then cat '${runsPath}'; exit 0; fi`,
        'if [ "$1 $2" = "run view" ]; then echo "FAIL src/a.test.ts"; exit 0; fi',
        "exit 1",
      ].join("\n")
    );
    process.env.LOOPSYNC_GH_BIN = gh;

    const readLabel = async (): Promise<string | null> => {
      const record = JSON.parse((await readFile(evalLog, "utf8")).trim()) as {
        ciOutcome: string | null;
      };
      return record.ciOutcome;
    };

    await ciAction.handler({ runId: "run-label" }, { repoRoot: dir });
    expect(await readLabel()).toBe("pass");

    await writeFixture(
      dir,
      "label-runs.json",
      JSON.stringify([
        {
          databaseId: 202,
          name: "tests",
          status: "completed",
          conclusion: "failure",
          headSha,
          url: "https://example.test/runs/202",
        },
      ])
    );
    await ciAction.handler({ runId: "run-label" }, { repoRoot: dir });
    expect(await readLabel()).toBe("fail");

    // Still running: the previous label stays untouched.
    await writeFixture(
      dir,
      "label-runs.json",
      JSON.stringify([
        {
          databaseId: 203,
          name: "tests",
          status: "in_progress",
          conclusion: "",
          headSha,
          url: "https://example.test/runs/203",
        },
      ])
    );
    await ciAction.handler({ runId: "run-label" }, { repoRoot: dir });
    expect(await readLabel()).toBe("fail");
  });
});
