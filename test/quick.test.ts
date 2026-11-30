import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_QUICK_FULL_SUITE_PATTERNS, type Tier1Check } from "../src/adapters/detector.js";
import {
  listChangedFiles,
  planCheck,
  quickFallbackReason,
  QUICK_MAX_CHANGED_FILES,
  shellQuote,
  substituteChangedFiles,
} from "../src/verify/quick.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);

const check: Tier1Check = {
  id: "test",
  cmd: "npm test",
  quick: "npx vitest related --run {changedFiles}",
  timeoutSec: 60,
  required: true,
};

describe("quick checks", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-quick-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("single-quotes files with spaces and single quotes for a POSIX shell", async () => {
    const files = ["src/my file.ts", "src/it's.ts", "plain.ts"];
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    const cmd = substituteChangedFiles("printf '%s\\n' {changedFiles}", files);
    expect(cmd).toBe(`printf '%s\\n' 'src/my file.ts' 'src/it'\\''s.ts' 'plain.ts'`);
    const { stdout } = await execFileAsync("sh", ["-c", cmd]);
    expect(stdout.split("\n").filter(Boolean)).toEqual(files);
  });

  it("keeps $-patterns in file names literal", async () => {
    const files = ["src/$&.ts", "a$$b.ts"];
    const cmd = substituteChangedFiles("printf '%s\\n' {changedFiles}", files);
    expect(cmd).toBe(`printf '%s\\n' 'src/$&.ts' 'a$$b.ts'`);
    const { stdout } = await execFileAsync("sh", ["-c", cmd]);
    expect(stdout.split("\n").filter(Boolean)).toEqual(files);
  });

  it("lists committed, staged, unstaged, and untracked changes against the base", async () => {
    await initRepo(dir);
    await writeFixture(dir, "keep.txt", "1\n");
    await writeFixture(dir, "edit.txt", "1\n");
    await writeFixture(dir, ".gitignore", "ignored.txt\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const base = (await git(dir, ["rev-parse", "HEAD"])).trim();

    await writeFixture(dir, "committed.txt", "c\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "committed");
    await writeFixture(dir, "staged.txt", "s\n");
    await git(dir, ["add", "staged.txt"]);
    await writeFixture(dir, "edit.txt", "2\n");
    await writeFixture(dir, "new dir/it's untracked.txt", "u\n");
    await writeFixture(dir, "ignored.txt", "i\n");

    expect(await listChangedFiles(dir, base)).toEqual([
      "committed.txt",
      "edit.txt",
      "new dir/it's untracked.txt",
      "staged.txt",
    ]);
  });

  it("runs the quick command with substituted files when it is safe", async () => {
    await writeFixture(dir, "src/a b.ts", "a\n");
    const files = ["src/a b.ts"];
    const fallback = await quickFallbackReason({
      cwd: dir,
      changedFiles: files,
      fullSuitePatterns: DEFAULT_QUICK_FULL_SUITE_PATTERNS,
    });
    expect(fallback).toBeNull();
    expect(planCheck(check, "quick", files, fallback)).toEqual({
      mode: "quick",
      cmd: "npx vitest related --run 'src/a b.ts'",
      changedFileCount: 1,
    });
  });

  it("falls back to the full command for each reason", async () => {
    await writeFixture(dir, "src/a.ts", "a\n");
    await writeFixture(dir, "packages/x/package.json", "{}\n");
    const reason = (changedFiles: string[]) =>
      quickFallbackReason({
        cwd: dir,
        changedFiles,
        fullSuitePatterns: DEFAULT_QUICK_FULL_SUITE_PATTERNS,
      });

    expect(await reason([])).toBe("no-changes");
    expect(await reason(["src/a.ts", "packages/x/package.json"])).toBe("full-suite-pattern");
    expect(await reason(["package-lock.json"])).toBe("full-suite-pattern");
    expect(await reason(["tsconfig.build.json"])).toBe("full-suite-pattern");
    expect(await reason(["test/setup/watchdog.ts"])).toBe("full-suite-pattern");
    expect(await reason(["src/a.ts", "src/gone.ts"])).toBe("deleted-file");
    const many = Array.from({ length: QUICK_MAX_CHANGED_FILES + 1 }, (_, i) => `src/f${i}.ts`);
    expect(await reason(many)).toBe("too-many-files");
    expect(await reason(["src/a.ts"])).toBeNull();

    expect(planCheck(check, "quick", ["src/gone.ts"], "deleted-file")).toEqual({
      mode: "full",
      cmd: "npm test",
      fullReason: "deleted-file",
    });
    expect(planCheck(check, "full", ["src/a.ts"], null)).toMatchObject({
      cmd: "npm test",
      fullReason: "mode-full",
    });
    const { quick: _quick, ...noQuick } = check;
    expect(planCheck(noQuick, "quick", ["src/a.ts"], null)).toMatchObject({
      mode: "full",
      cmd: "npm test",
      fullReason: "no-quick",
    });
  });

  it("treats a file deleted in the worktree as a deleted-file fallback", async () => {
    await initRepo(dir);
    await writeFixture(dir, "src/a.ts", "a\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const base = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await rm(join(dir, "src/a.ts"));
    const files = await listChangedFiles(dir, base);
    expect(files).toEqual(["src/a.ts"]);
    expect(
      await quickFallbackReason({ cwd: dir, changedFiles: files, fullSuitePatterns: [] })
    ).toBe("deleted-file");
  });
});
