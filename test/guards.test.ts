import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkDiffGuard,
  evaluateFailureHash,
  findProtectedOwnedPaths,
  globStaticPrefix,
  globToRegExp,
  matchesGlob,
  redactSecrets,
  redactSecretsCounted,
} from "../src/guards/circuit-breaker.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

describe("findProtectedOwnedPaths", () => {
  const protectedPaths = [
    ".github/workflows/**",
    "infra/terraform/**",
    "**/migrations/**",
    "loopsync.json",
    "INVARIANTS.md",
  ];

  it("takes the literal prefix before the first wildcard", () => {
    expect(globStaticPrefix(".github/workflows/**")).toBe(".github/workflows/");
    expect(globStaticPrefix("**/migrations/**")).toBe("");
    expect(globStaticPrefix("loopsync.json")).toBe("loopsync.json");
  });

  it("flags exact matches and globs that cover a protected prefix", () => {
    const owned = [
      ".github/workflows/ci.yml",
      ".github/**",
      "**",
      "*.json",
      "src/**",
      "test/**",
      "docs/*.md",
      ".github/ISSUE_TEMPLATE.md",
    ];
    const found = findProtectedOwnedPaths([{ id: "T1", ownedPaths: owned }], protectedPaths);
    expect(found).toEqual([
      { taskId: "T1", ownedPath: ".github/workflows/ci.yml", protectedPattern: ".github/workflows/**" },
      { taskId: "T1", ownedPath: ".github/**", protectedPattern: ".github/workflows/**" },
      { taskId: "T1", ownedPath: "**", protectedPattern: ".github/workflows/**" },
      { taskId: "T1", ownedPath: "*.json", protectedPattern: "loopsync.json" },
    ]);
  });
});

describe("evaluateFailureHash", () => {
  it("aborts after three identical hashes", () => {
    expect(evaluateFailureHash(["a", "a"], "a").abort).toBe(true);
    expect(evaluateFailureHash([], "a").abort).toBe(false);
    expect(evaluateFailureHash(["a"], "a").abort).toBe(false);
    expect(evaluateFailureHash(["a", "b"], "a").abort).toBe(false);
    expect(evaluateFailureHash(["a", "a", "b"], "b").abort).toBe(false);
    expect(evaluateFailureHash(["a", "a", "b"], "a").abort).toBe(false);
  });

  it("honors a custom abort threshold", () => {
    expect(evaluateFailureHash(["a"], "a", 2).abort).toBe(true);
    expect(evaluateFailureHash(["a", "b"], "a", 2).abort).toBe(false);
  });
});

describe("redactSecrets", () => {
  const tokens = [
    `ghp_${"A".repeat(24)}`,
    `gho_${"B".repeat(24)}`,
    `ghs_${"C".repeat(24)}`,
    `github_pat_${"D".repeat(30)}`,
    `sk-${"e".repeat(30)}`,
    `sk-ant-${"f".repeat(24)}`,
    `AKIA${"G".repeat(16)}`,
    `Bearer ${"h".repeat(20)}`,
  ];

  it("redacts every supported credential shape", () => {
    const text = `before ${tokens.join(" middle ")} after`;
    const redacted = redactSecrets(text);
    for (const token of tokens) {
      expect(redacted).not.toContain(token);
    }
    expect(redacted).toContain("[REDACTED");
    expect(redacted.startsWith("before")).toBe(true);
    expect(redacted.endsWith("after")).toBe(true);
  });

  it("leaves ordinary text alone", () => {
    const text = "sk-learn is a course. Bearer facts only. AKIA is a word prefix.";
    expect(redactSecrets(text)).toBe(text);
  });

  it("redacts multiple occurrences", () => {
    const token = `ghp_${"Z".repeat(24)}`;
    const redacted = redactSecrets(`${token} and ${token}`);
    expect(redacted.match(/\[REDACTED:github-token\]/g)).toHaveLength(2);
  });
});

describe("redactSecretsCounted", () => {
  it("returns the redacted text and the replacement count", () => {
    const token = `ghp_${"Z".repeat(24)}`;
    const text = `${token} and ${token} and sk-ant-${"f".repeat(24)}`;
    const result = redactSecretsCounted(text);
    expect(result.text).toBe(redactSecrets(text));
    expect(result.count).toBe(3);
  });

  it("returns zero for ordinary text", () => {
    expect(redactSecretsCounted("plain text")).toEqual({ text: "plain text", count: 0 });
  });
});

describe("glob matching", () => {
  it("supports **, * and ?", () => {
    expect(matchesGlob("db/migrations/001.sql", ["**/migrations/**"])).toBe(true);
    expect(matchesGlob("migrations/001.sql", ["**/migrations/**"])).toBe(true);
    expect(matchesGlob("src/migrations/001.sql", ["**/migrations/**"])).toBe(true);

    expect(matchesGlob("src/a.ts", ["src/*.ts"])).toBe(true);
    expect(matchesGlob("src/a/b.ts", ["src/*.ts"])).toBe(false);
    expect(matchesGlob("a.ts", ["**/*.ts"])).toBe(true);
    expect(matchesGlob("src/a/b.ts", ["**/*.ts"])).toBe(true);
    expect(matchesGlob("src/test.ts", ["src/**/test.ts"])).toBe(true);
    expect(matchesGlob("src/a/b/test.ts", ["src/**/test.ts"])).toBe(true);

    expect(matchesGlob("a.md", ["?.md"])).toBe(true);
    expect(matchesGlob("ab.md", ["?.md"])).toBe(false);
    expect(matchesGlob("loopsync.json", ["loopsync.json"])).toBe(true);
    expect(matchesGlob("nested/loopsync.json", ["loopsync.json"])).toBe(false);
  });

  it("escapes regex metacharacters in literal globs", () => {
    expect(globToRegExp("src/a+b.ts").test("src/a+b.ts")).toBe(true);
    expect(globToRegExp("src/a+b.ts").test("src/aab.ts")).toBe(false);
  });
});

describe("checkDiffGuard", () => {
  let dir: string;
  let baseSha: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-guard-");
    await initRepo(dir);
    await writeFixture(dir, ".github/workflows/ci.yml", "name: ci\n");
    await writeFixture(dir, "src/a.ts", "export const a = 1;\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    await writeFixture(dir, ".github/workflows/ci.yml", "name: ci\non: push\n");
    await writeFixture(dir, "src/a.ts", "export const a = 2;\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "change");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("fails on a protected path", async () => {
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [".github/workflows/**", "INVARIANTS.md"],
    });
    expect(result.ok).toBe(false);
    expect(result.protectedMatches).toEqual([".github/workflows/ci.yml"]);
    expect(result.violations[0]).toMatch(/Protected path modified/);
    expect(result.totalFiles).toBe(2);
    expect(result.totalLines).toBe(3);
  });

  it("allows only explicitly exempted protected paths", async () => {
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [".github/workflows/**"],
      exemptPaths: [".github/workflows/ci.yml"],
    });
    expect(result.ok).toBe(true);
    expect(result.protectedMatches).toEqual([".github/workflows/ci.yml"]);
  });

  it("enforces the file blast radius", async () => {
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffFiles: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.join(" ")).toMatch(/2 files \(max 1\)/);
  });

  it("enforces the line blast radius", async () => {
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffLines: 2,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.join(" ")).toMatch(/3 lines \(max 2\)/);
  });

  it("passes a small diff under the limits", async () => {
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffFiles: 10,
      maxDiffLines: 10,
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("over-limit message names the base SHA, the whole-run scope, and how to continue", async () => {
    const result = await checkDiffGuard(dir, { baseSha, protectedPaths: [], maxDiffLines: 2 });
    const message = result.violations.join(" ");
    expect(message).toContain(baseSha.slice(0, 12));
    expect(message).toMatch(/whole run diff/);
    expect(message).toMatch(/land the verified work and start a new run/);
    expect(message).toMatch(/guards\.maxDiffLines \/ guards\.maxDiffFiles in loopsync\.json/);
  });

  it("warns at diffWarnRatio of a limit without failing", async () => {
    // The fixture diff is 2 files and 3 lines.
    const result = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffFiles: 2,
      maxDiffLines: 3,
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings?.join(" ")).toMatch(/2 of max 2 files/);
    expect(result.warnings?.join(" ")).toMatch(/3 of max 3 lines/);

    const below = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffFiles: 10,
      maxDiffLines: 4,
      diffWarnRatio: 0.8,
    });
    expect(below.warnings).toEqual([]);

    const custom = await checkDiffGuard(dir, {
      baseSha,
      protectedPaths: [],
      maxDiffFiles: 10,
      maxDiffLines: 4,
      diffWarnRatio: 0.75,
    });
    expect(custom.warnings).toEqual([expect.stringMatching(/3 of max 4 lines \(75%, warn at 75%\)/)]);
  });
});
