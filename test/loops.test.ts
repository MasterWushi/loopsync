import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeLoops,
  loopsInputSchema,
  parseLoopsMd,
  type LoopsDeps,
} from "../src/actions/loops.js";
import type { WaveDeps } from "../src/actions/wave.js";
import { runGh } from "../src/git/github.js";
import { readRunState, readTasks, runDirectory } from "../src/state/store.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };
const LOOP_DEPS: LoopsDeps = { waveDeps: NO_WAIT, gh: runGh };

const LOOP_BODY = "Prefer the smallest change and mention the issue number.";

function loopsFile(overrides: { maxIssues?: number; harness?: string } = {}): string {
  return [
    "# Loops",
    "",
    "## fix",
    "```yaml",
    'trigger: { label: "loopsync:fix" }',
    `harness: ${overrides.harness ?? "claude"}`,
    `maxIssues: ${overrides.maxIssues ?? 1}`,
    "```",
    "",
    LOOP_BODY,
    "",
  ].join("\n");
}

function issueJson(issue: { number: number; title: string; url: string }): string {
  return JSON.stringify({
    number: issue.number,
    title: issue.title,
    body: `- [ ] Fix issue ${issue.number}`,
    state: "OPEN",
    labels: [{ name: "loopsync:fix" }],
    comments: [],
    url: issue.url,
  });
}

interface RepoOptions {
  issues?: Array<{ number: number; title: string; url: string }>;
  /** Open PR numbers keyed by head branch, as `gh pr list --head <branch>` would return. */
  openPrs?: Record<string, number>;
  maxIssues?: number;
  identicalFailureAbortCount?: number;
}

async function writeFakeGh(
  root: string,
  options: RepoOptions = {}
): Promise<string> {
  const issues =
    options.issues ?? [
      { number: 42, title: "Fix the thing", url: "https://github.com/o/r/issues/42" },
    ];
  const prLists = Object.entries(options.openPrs ?? {})
    .map(
      ([branch, number]) =>
        `          ${branch}) printf '%s\\n' '${JSON.stringify([{ number }])}'; exit 0 ;;`
    )
    .join("\n");
  const issueViews = issues
    .map(
      (issue) =>
        `      ${issue.number}) printf '%s\\n' '${issueJson(issue)}'; exit 0 ;;`
    )
    .join("\n");

  const path = join(root, "gh-fake.sh");
  const createdMarker = join(root, "pr-created");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      'if [ -n "$GH_LOG" ]; then printf "%s\\n" "$*" >> "$GH_LOG"; fi',
      'case "$1 $2" in',
      '  "auth status") exit 0 ;;',
      '  "repo view") printf \'%s\\n\' \'{"owner":{"login":"o"},"name":"r","defaultBranchRef":{"name":"main"}}\'; exit 0 ;;',
      `  "issue list") printf '%s\\n' '${JSON.stringify(issues)}'; exit 0 ;;`,
      "  \"issue view\")",
      '    case "$3" in',
      issueViews || "      *) exit 1 ;;",
      "    esac",
      "    exit 1 ;;",
      '  "pr list")',
      `    if [ -f '${createdMarker}' ]; then`,
      `      printf '%s\\n' '[{"number":7,"url":"https://github.com/o/r/pull/7"}]'`,
      "      exit 0",
      "    fi",
      '    previous=""',
      '    for argument in "$@"; do',
      '      if [ "$previous" = "--head" ]; then',
      '        case "$argument" in',
      prLists || '          *) ;;',
      '        esac',
      "      fi",
      '      previous="$argument"',
      "    done",
      '    printf \'%s\\n\' \'[]\'',
      "    exit 0 ;;",
      `  "pr create") : > '${createdMarker}'; printf '%s\\n' 'https://github.com/o/r/pull/7'; exit 0 ;;`,
      '  "pr edit") exit 0 ;;',
      "esac",
      "exit 1",
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

/** Fake harness: edits a task-specific file and commits, or fails when FAKE_MODE=fail. */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-harness.sh");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      "set -eu",
      'if [ -n "${FAKE_PROMPT_LOG:-}" ]; then printf "%s\\n" "$2" > "$FAKE_PROMPT_LOG"; fi',
      'if [ "${FAKE_MODE:-ok}" = "fail" ]; then',
      '  echo "fake harness failure" >&2',
      "  exit 1",
      "fi",
      "dir=$(pwd)",
      'task=${dir##*--}',
      'printf "work %s\\n" "$(basename "$dir")" > "task-$task.txt"',
      "git add -A",
      'git -c user.name=fake -c user.email=fake@example.test commit -m "fake task commit" >/dev/null',
      "",
    ].join("\n")
  );
  await chmod(path, 0o755);
  return path;
}

interface Fixture {
  repo: string;
  origin: string;
  ghLog: string;
}

async function setupRepo(root: string, options: RepoOptions = {}): Promise<Fixture> {
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", origin]);

  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n\nTest instructions.\n");
  await writeFixture(repo, "README.md", "base\n");
  await writeFixture(repo, "LOOPS.md", loopsFile({ maxIssues: options.maxIssues ?? 1 }));
  await writeFixture(
    repo,
    "loopsync.json",
    JSON.stringify({
      // The fake harness records its last prompt; the engine reviewer would overwrite it, and
      // these end-to-end loops tests assert on the builder prompt.
      review: { mode: "off" },
      verification: {
        tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
      },
      ...(options.identicalFailureAbortCount
        ? { circuitBreakers: { identicalFailureAbortCount: options.identicalFailureAbortCount } }
        : {}),
    })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);

  const ghLog = join(root, "gh.log");
  process.env.LOOPSYNC_GH_BIN = await writeFakeGh(root, options);
  process.env.GH_LOG = ghLog;
  return { repo, origin, ghLog };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function runInput(overrides: Record<string, unknown> = {}) {
  return loopsInputSchema.parse({ op: "run", name: "fix", ...overrides });
}

describe("LOOPS.md parser", () => {
  it("parses loops, defaults the config, and captures the body as the prompt suffix", () => {
    const loops = parseLoopsMd(
      [
        "# Loops",
        "",
        "## fix",
        "```yaml",
        'trigger: { label: "loopsync:fix" }',
        "```",
        "",
        LOOP_BODY,
        "",
        "## review",
        "```yml",
        'trigger: { label: "loopsync:review" }',
        "harness: codex",
        "maxIssues: 2",
        "```",
        "Review only.",
        "",
      ].join("\n")
    );

    expect(loops.map((loop) => loop.name)).toEqual(["fix", "review"]);
    expect(loops[0]).toMatchObject({
      line: 3,
      promptSuffix: LOOP_BODY,
      config: { trigger: { label: "loopsync:fix" }, harness: "claude", maxIssues: 1 },
    });
    expect(loops[1]).toMatchObject({
      line: 10,
      promptSuffix: "Review only.",
      config: { trigger: { label: "loopsync:review" }, harness: "codex", maxIssues: 2 },
    });
  });

  it("reports a missing yaml block with the loop name and line", () => {
    expect(() => parseLoopsMd("## fix\n\nNo config here.\n")).toThrow(
      /LOOPS\.md:1: loop "fix" has no fenced yaml block/
    );
  });

  it("reports an invalid harness with the loop name and line", () => {
    expect(() =>
      parseLoopsMd(
        ["## fix", "```yaml", 'trigger: { label: "loopsync:fix" }', "harness: gpt", "```"].join(
          "\n"
        )
      )
    ).toThrow(/LOOPS\.md:1: loop "fix" has invalid config: harness:/);
  });

  it("rejects duplicate loop names", () => {
    expect(() =>
      parseLoopsMd(
        [
          "## fix",
          "```yaml",
          'trigger: { label: "one" }',
          "```",
          "## fix",
          "```yaml",
          'trigger: { label: "two" }',
          "```",
        ].join("\n")
      )
    ).toThrow(/LOOPS\.md:5: duplicate loop name "fix" \(first defined at line 1\)/);
  });
});

describe("loops action", () => {
  let root: string;
  let savedGhBin: string | undefined;
  let savedClaudeBin: string | undefined;
  let savedGhLog: string | undefined;
  let savedFakeMode: string | undefined;
  let savedPromptLog: string | undefined;

  beforeEach(async () => {
    root = await makeTempDir("loopsync-loops-");
    savedGhBin = process.env.LOOPSYNC_GH_BIN;
    savedClaudeBin = process.env.LOOPSYNC_CLAUDE_BIN;
    savedGhLog = process.env.GH_LOG;
    savedFakeMode = process.env.FAKE_MODE;
    savedPromptLog = process.env.FAKE_PROMPT_LOG;
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["LOOPSYNC_GH_BIN", savedGhBin],
      ["LOOPSYNC_CLAUDE_BIN", savedClaudeBin],
      ["GH_LOG", savedGhLog],
      ["FAKE_MODE", savedFakeMode],
      ["FAKE_PROMPT_LOG", savedPromptLog],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await removeTempDir(root);
  });

  it("lists parsed loops", async () => {
    const fixture = await setupRepo(root);
    const source = [
      "## fix",
      "```yaml",
      'trigger: { label: "loopsync:fix" }',
      "maxIssues: 2",
      "```",
      "Fix it.",
      "",
    ].join("\n");
    await writeFixture(fixture.repo, "LOOPS.md", source);

    const result = await executeLoops(loopsInputSchema.parse({ op: "list" }), {
      repoRoot: fixture.repo,
    });
    expect(result.op).toBe("list");
    if (result.op !== "list") {
      throw new Error("expected list");
    }
    expect(result.loops).toEqual([
      {
        name: "fix",
        line: 1,
        trigger: { label: "loopsync:fix" },
        harness: "claude",
        maxIssues: 2,
      },
    ]);
  });

  it("runs an issue end to end through start, wave, verify, and pr", async () => {
    const fixture = await setupRepo(root);
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    const promptLog = join(root, "prompt.log");
    process.env.FAKE_PROMPT_LOG = promptLog;

    const result = await executeLoops(runInput(), { repoRoot: fixture.repo }, LOOP_DEPS);
    expect(result.op).toBe("run");
    if (result.op !== "run") {
      throw new Error("expected run");
    }
    expect(result.stoppedEarly).toBe(false);
    expect(result.results).toEqual([
      {
        issue: 42,
        title: "Fix the thing",
        url: "https://github.com/o/r/issues/42",
        runId: "issue-42",
        outcome: "pr_opened",
        prUrl: "https://github.com/o/r/pull/7",
      },
    ]);
    expect(result.plan).toEqual([]);

    const log = await readFile(fixture.ghLog, "utf8");
    expect(log).toContain(
      "issue list --label loopsync:fix --state open --json number,title,url --limit 1"
    );
    expect(log).toContain("pr list --head loopsync/issue-42 --state open --json number");
    expect(log).toContain("pr create --draft --head loopsync/issue-42");

    const tasks = await readTasks(fixture.repo, "issue-42");
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]?.status).toBe("completed");
    const state = await readRunState(fixture.repo, "issue-42");
    expect(state.status).toBe("pr_open");
    expect(state.prNumber).toBe(7);
    expect(
      await readFile(join(state.worktreePath, "task-T1.txt"), "utf8")
    ).toContain("work issue-42--T1");
    expect(
      (await git(fixture.origin, ["rev-parse", "refs/heads/loopsync/issue-42"])).trim()
    ).toMatch(/^[0-9a-f]{40}$/);

    const prompt = await readFile(promptLog, "utf8");
    expect(prompt).toContain("# Task");
    expect(prompt).toContain(LOOP_BODY);
    expect(prompt.indexOf(LOOP_BODY)).toBeGreaterThan(prompt.indexOf("## Attempt"));
  });

  it("skips an issue that already has an open loopsync PR", async () => {
    const fixture = await setupRepo(root, {
      openPrs: { "loopsync/issue-42": 11 },
    });

    const result = await executeLoops(runInput(), { repoRoot: fixture.repo }, LOOP_DEPS);
    if (result.op !== "run") {
      throw new Error("expected run");
    }
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.outcome).toBe("skipped");
    expect(result.results[0]?.reason).toContain("open PR #11");
    expect(await fileExists(join(fixture.repo, ".loopsync"))).toBe(false);

    const log = await readFile(fixture.ghLog, "utf8");
    expect(log).toContain("pr list --head loopsync/issue-42");
    expect(log).not.toContain("issue view");
    expect(log).not.toContain("pr create");
  });

  it("--dry-run lists the steps and changes nothing", async () => {
    const fixture = await setupRepo(root);

    const result = await executeLoops(
      runInput({ dryRun: true }),
      { repoRoot: fixture.repo },
      LOOP_DEPS
    );
    if (result.op !== "run") {
      throw new Error("expected run");
    }
    expect(result.dryRun).toBe(true);
    expect(result.results).toEqual([]);
    expect(result.plan).toHaveLength(1);
    expect(result.plan[0]).toMatchObject({ issue: 42, runId: "issue-42" });
    expect(result.plan[0]?.steps[0]).toBe("start --issue 42 --run-id issue-42");
    expect(result.plan[0]?.steps[1]).toContain("wave --run-id issue-42 --harness claude");
    expect(await fileExists(join(fixture.repo, ".loopsync"))).toBe(false);

    const log = await readFile(fixture.ghLog, "utf8");
    expect(log).toContain("issue list --label loopsync:fix");
    expect(log).not.toContain("issue view");
    expect(log).not.toContain("pr create");
  });

  it("stops at the first breaker trip and does not start the next issue", async () => {
    const fixture = await setupRepo(root, {
      issues: [
        { number: 42, title: "Fix the thing", url: "https://github.com/o/r/issues/42" },
        { number: 43, title: "Fix another thing", url: "https://github.com/o/r/issues/43" },
      ],
      maxIssues: 2,
      identicalFailureAbortCount: 2,
    });
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    process.env.FAKE_MODE = "fail";

    const result = await executeLoops(runInput(), { repoRoot: fixture.repo }, LOOP_DEPS);
    if (result.op !== "run") {
      throw new Error("expected run");
    }
    expect(result.stoppedEarly).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.outcome).toBe("aborted");
    expect(result.results[0]?.reason).toMatch(/Identical failure hash/);
    expect(await fileExists(runDirectory(fixture.repo, "issue-42"))).toBe(true);
    expect(await fileExists(runDirectory(fixture.repo, "issue-43"))).toBe(false);
    expect(
      await fileExists(join(fixture.repo, ".loopsync", "worktrees", "issue-43"))
    ).toBe(false);

    const log = await readFile(fixture.ghLog, "utf8");
    expect(log).not.toContain("issue view 43");
  });
});
