import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRegistry, registerRepo, registryPath } from "../src/telemetry/registry.js";

let base: string;
let env: NodeJS.ProcessEnv;

function at(iso: string): () => Date {
  return () => new Date(iso);
}

async function makeRepo(name: string, config?: unknown): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  if (config !== undefined) {
    await writeFile(join(root, "loopsync.json"), JSON.stringify(config));
  }
  return root;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "loopsync-registry-")));
  env = { LOOPSYNC_HOME: join(base, "home") };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("repo registry", () => {
  it("adds a repo with firstSeen and lastSeen", async () => {
    const root = await makeRepo("repo");
    const entry = await registerRepo(root, { env, now: at("2026-01-01T00:00:00.000Z") });
    expect(entry).toEqual({
      root,
      firstSeen: "2026-01-01T00:00:00.000Z",
      lastSeen: "2026-01-01T00:00:00.000Z",
    });
    const registry = await readRegistry(env);
    expect(registry).toEqual({ schema: 1, repos: [entry] });
    expect(registryPath(env)).toBe(join(base, "home", "repos.json"));
  });

  it("adds a repo once and later updates only lastSeen", async () => {
    const root = await makeRepo("repo");
    await registerRepo(root, { env, now: at("2026-01-01T00:00:00.000Z") });
    await registerRepo(root, { env, now: at("2026-02-01T00:00:00.000Z") });
    const registry = await readRegistry(env);
    expect(registry.repos).toEqual([
      { root, firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-02-01T00:00:00.000Z" },
    ]);
  });

  it("normalizes a .loopsync/worktrees path to the main root (no git)", async () => {
    const root = await makeRepo("repo");
    const worktree = join(root, ".loopsync", "worktrees", "run-1--T1");
    await mkdir(worktree, { recursive: true });
    await registerRepo(worktree, { env, now: at("2026-01-01T00:00:00.000Z") });
    const registry = await readRegistry(env);
    expect(registry.repos.map((repo) => repo.root)).toEqual([root]);
  });

  it("normalizes a linked git worktree to the main checkout root", async () => {
    const root = await makeRepo("gitrepo");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git(root, "init", "-q");
    git(root, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = join(root, ".loopsync", "worktrees", "wt");
    git(root, "worktree", "add", "-q", "-b", "wt-branch", worktree);
    await registerRepo(worktree, { env, now: at("2026-01-01T00:00:00.000Z") });
    await registerRepo(root, { env, now: at("2026-01-02T00:00:00.000Z") });
    const registry = await readRegistry(env);
    expect(registry.repos).toEqual([
      { root, firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-02T00:00:00.000Z" },
    ]);
  });

  it("skips a repo with telemetry.enabled false", async () => {
    const root = await makeRepo("repo", { telemetry: { enabled: false } });
    expect(await registerRepo(root, { env })).toBeNull();
    await expect(stat(registryPath(env))).rejects.toThrow();
  });

  it("replaces a corrupt registry with a fresh one", async () => {
    const root = await makeRepo("repo");
    await mkdir(join(base, "home"), { recursive: true });
    await writeFile(registryPath(env), "{not json");
    await registerRepo(root, { env, now: at("2026-01-01T00:00:00.000Z") });
    expect(JSON.parse(await readFile(registryPath(env), "utf8"))).toEqual({
      schema: 1,
      repos: [{ root, firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z" }],
    });

    // A valid JSON file with the wrong shape is replaced, not merged.
    await writeFile(registryPath(env), JSON.stringify({ schema: 1, repos: [{ root: "/x" }] }));
    await registerRepo(root, { env, now: at("2026-01-02T00:00:00.000Z") });
    const registry = await readRegistry(env);
    expect(registry.repos.map((repo) => repo.root)).toEqual([root]);
    expect(registry.repos[0]?.firstSeen).toBe("2026-01-02T00:00:00.000Z");
  });

  it("does not throw when the home is unwritable", async () => {
    const root = await makeRepo("repo");
    const blocker = join(base, "blocker");
    await writeFile(blocker, "file, not a directory");
    const badEnv = { LOOPSYNC_HOME: join(blocker, "home") };
    await expect(registerRepo(root, { env: badEnv })).resolves.toBeNull();
  });

  it("writes the registry with mode 0600", async () => {
    const root = await makeRepo("repo");
    await registerRepo(root, { env });
    const info = await stat(registryPath(env));
    expect(info.mode & 0o777).toBe(0o600);
  });
});
