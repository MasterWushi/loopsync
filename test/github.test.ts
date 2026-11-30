import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNotCrossRepoPr,
  buildAttachArgs,
  ghVersion,
  publishDraftPr,
  supportsAttach,
} from "../src/git/github.js";
import {
  git,
  gitCommit,
  initRepo,
  makeTempDir,
  removeTempDir,
  writeFixture,
} from "./helpers.js";

describe("github safety guards", () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-gh-");
    savedEnv.LOOPSYNC_GH_BIN = process.env.LOOPSYNC_GH_BIN;
    savedEnv.GH_LOG = process.env.GH_LOG;
  });

  afterEach(async () => {
    if (savedEnv.LOOPSYNC_GH_BIN === undefined) {
      delete process.env.LOOPSYNC_GH_BIN;
    } else {
      process.env.LOOPSYNC_GH_BIN = savedEnv.LOOPSYNC_GH_BIN;
    }
    if (savedEnv.GH_LOG === undefined) {
      delete process.env.GH_LOG;
    } else {
      process.env.GH_LOG = savedEnv.GH_LOG;
    }
    await removeTempDir(dir);
  });

  async function fakeGh(name: string, body: string): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  }

  it("aborts a cross-repository PR with exit code 40", async () => {
    const gh = await fakeGh(
      "gh-cross.sh",
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo "true"; exit 0; fi\nexit 1'
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    await expect(assertNotCrossRepoPr(dir, 7)).rejects.toMatchObject({
      name: "CrossRepoPrError",
      exitCode: 40,
    });
  });

  it("allows a same-repository PR", async () => {
    const gh = await fakeGh(
      "gh-same.sh",
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo "false"; exit 0; fi\nexit 1'
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    await expect(assertNotCrossRepoPr(dir, 7)).resolves.toBeUndefined();
  });

  it("refuses to publish from a detached HEAD", async () => {
    await initRepo(dir);
    await writeFixture(dir, "README.md", "x\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    await git(dir, ["checkout", "--detach"]);

    await expect(publishDraftPr(dir, { runId: "run-x", title: "Test" })).rejects.toThrow(
      /branch is empty/
    );
  });

  it("pushes, uses --head and --body-file, and redacts the PR body", async () => {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);

    const logPath = join(dir, "gh-args.log");
    const gh = await fakeGh(
      "gh-pr.sh",
      [
        'if [ -n "$GH_LOG" ]; then printf "%s\\n" "$*" >> "$GH_LOG"; fi',
        'case "$1 $2" in',
        '  "auth status") exit 0 ;;',
        '  "repo view") echo \'{"owner":{"login":"o"},"name":"r","defaultBranchRef":{"name":"main"}}\'; exit 0 ;;',
        '  "pr list") echo "[]"; exit 0 ;;',
        '  "pr create") echo "https://github.com/o/r/pull/7"; exit 0 ;;',
        '  "pr edit") exit 0 ;;',
        "esac",
        "exit 0",
      ].join("\n")
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = logPath;

    const token = `ghp_${"W".repeat(24)}`;
    const result = await publishDraftPr(repo, {
      runId: "run-x",
      title: "Test PR",
      issueNumber: 5,
      body: "Implements the thing.",
      receiptMarkdown: `| Check | Result |\n| :--- | :--- |\n| token | ${token} |`,
    });

    expect(result.created).toBe(true);
    expect(result.branch).toBe("main");
    expect(result.base).toBe("main");
    expect(result.url).toBe("https://github.com/o/r/pull/7");

    const args = await readFile(logPath, "utf8");
    expect(args).toContain("--head main");
    expect(args).toContain("--body-file");
    expect(args).not.toMatch(/--body(?!-file)/);
    expect(args).toContain("--draft");
    expect(args).toContain("--base main");

    const body = await readFile(result.bodyPath, "utf8");
    expect(body).toContain("Closes #5");
    expect(body).toContain("## Verification Receipt");
    expect(body).not.toContain(token);
    expect(body).toContain("[REDACTED:github-token]");

    const remoteHead = (await git(repo, ["rev-parse", "origin/main"])).trim();
    expect(remoteHead).toBe((await git(repo, ["rev-parse", "HEAD"])).trim());
  });

  it("parses gh --version and gates --attach on 2.99.0", async () => {
    const gh = await fakeGh(
      "gh-version.sh",
      'if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (2026-01-01)"; exit 0; fi\nexit 1'
    );
    process.env.LOOPSYNC_GH_BIN = gh;

    expect(await ghVersion(dir)).toBe("gh version 2.99.0 (2026-01-01)");
    expect(supportsAttach("gh version 2.99.0 (2026-01-01)")).toBe(true);
    expect(supportsAttach("2.99.0")).toBe(true);
    expect(supportsAttach("gh version 2.100.0 (2026-01-01)")).toBe(true);
    expect(supportsAttach("gh version 2.98.9 (2026-01-01)")).toBe(false);
    expect(supportsAttach("gh version 3.0.0 (2026-01-01)")).toBe(true);
    expect(supportsAttach("not a version")).toBe(false);
  });

  it("deduplicates and caps attachment args at 50", () => {
    const deduped = buildAttachArgs(["/x.png", "/x.png", "/y.png"]);
    expect(deduped).toEqual({
      args: ["--attach", "/x.png", "--attach", "/y.png"],
      capped: false,
      dropped: 0,
    });

    const many = [
      "/tmp/a.png",
      "/tmp/a.png",
      ...Array.from({ length: 51 }, (_, index) => `/tmp/shot-${index}.png`),
    ];
    const capped = buildAttachArgs(many);
    expect(capped.capped).toBe(true);
    expect(capped.dropped).toBe(2);
    expect(capped.args).toHaveLength(100);
    expect(capped.args.filter((arg) => arg === "--attach")).toHaveLength(50);
    expect(capped.args.slice(0, 2)).toEqual(["--attach", "/tmp/a.png"]);
  });

  async function setupPublishRepo(version: string): Promise<{ repo: string; logPath: string }> {
    const origin = join(dir, "origin.git");
    await git(dir, ["init", "--bare", origin]);
    const repo = join(dir, "repo");
    await initRepo(repo);
    await writeFixture(repo, "README.md", "hello\n");
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, "base");
    await git(repo, ["remote", "add", "origin", origin]);
    await git(repo, ["push", "-u", "origin", "main"]);

    const logPath = join(dir, "gh-args.log");
    const gh = await fakeGh(
      "gh-attach.sh",
      [
        'if [ -n "$GH_LOG" ]; then printf "%s\\n" "$*" >> "$GH_LOG"; fi',
        `if [ "$1" = "--version" ]; then echo "gh version ${version} (2026-01-01)"; exit 0; fi`,
        'case "$1 $2" in',
        '  "auth status") exit 0 ;;',
        '  "repo view") echo \'{"owner":{"login":"o"},"name":"r","defaultBranchRef":{"name":"main"}}\'; exit 0 ;;',
        '  "pr list") echo \'[{"number":7,"url":"https://github.com/o/r/pull/7"}]\'; exit 0 ;;',
        '  "pr edit") exit 0 ;;',
        '  "pr create") echo "https://github.com/o/r/pull/7"; exit 0 ;;',
        "esac",
        "exit 1",
      ].join("\n")
    );
    process.env.LOOPSYNC_GH_BIN = gh;
    process.env.GH_LOG = logPath;
    return { repo, logPath };
  }

  it("attaches tier 2 screenshots with gh pr edit --attach", async () => {
    const { repo, logPath } = await setupPublishRepo("2.99.0");
    const shots = [
      join(dir, "shot-a.png"),
      join(dir, "shot-a.png"),
      join(dir, "shot-b.png"),
    ];

    const result = await publishDraftPr(repo, {
      runId: "run-x",
      title: "Test PR",
      attachPaths: shots,
    });

    expect(result.warnings).toEqual([]);
    const args = await readFile(logPath, "utf8");
    expect(args).toContain("pr edit 7");
    expect(args).toContain(`--attach ${shots[0]}`);
    expect(args).toContain(`--attach ${shots[2]}`);
    expect(args.match(/--attach/g)).toHaveLength(2);
  });

  it("warns instead of attaching when gh predates --attach", async () => {
    const { repo, logPath } = await setupPublishRepo("2.98.9");

    const result = await publishDraftPr(repo, {
      runId: "run-x",
      title: "Test PR",
      attachPaths: [join(dir, "shot.png")],
    });

    expect(result.warnings.join(" ")).toMatch(/does not support --attach/);
    expect(await readFile(logPath, "utf8")).not.toContain("--attach");
  });
});
