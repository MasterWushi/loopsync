import { access, lstat, mkdir, readdir, readFile, readlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRollback } from "../src/actions/rollback.js";
import {
  defaultUpdateCliPath,
  maybeStartBackgroundUpdate,
  runUpdate,
  type BackgroundSpawn,
} from "../src/actions/update.js";
import {
  ensureSourceGit,
  extractTag,
  listVersionTags,
  releaseDirectory,
  switchCurrent,
  type BuildReleaseInput,
  type SmokeTest,
} from "../src/update/install.js";
import { acquireUpdateLock, updateLockPath } from "../src/update/lock.js";
import {
  autoUpdateMode,
  currentLinkPath,
  emptyUpdateState,
  normalizeTag,
  parseSemver,
  tagForSemver,
  pickLatestTag,
  readUpdateState,
  sourceGitPath,
  updateHome,
  writeUpdateState,
} from "../src/update/state.js";
import { VERSION, packageRoot } from "../src/version.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const passSmoke: SmokeTest = async () => {};

const BASE_VERSION = parseSemver(VERSION);
if (!BASE_VERSION) {
  throw new Error(`Unexpected package version ${VERSION}`);
}
const V1 = tagForSemver(BASE_VERSION);
const V2 = `v${BASE_VERSION.major}.${BASE_VERSION.minor + 1}.0`;
const V3 = `v${BASE_VERSION.major}.${BASE_VERSION.minor + 2}.0`;
const V4 = `v${BASE_VERSION.major}.${BASE_VERSION.minor + 3}.0`;
const V5 = `v${BASE_VERSION.major}.${BASE_VERSION.minor + 4}.0`;

function fakeBuild(calls: string[] = []): (input: BuildReleaseInput) => Promise<void> {
  return async (input) => {
    calls.push(input.tag);
    await mkdir(join(input.targetDir, "dist", "bin"), { recursive: true });
    await writeFile(join(input.targetDir, "dist", "bin", "loopsync.js"), "#!/usr/bin/env node\n");
    await writeFile(
      join(input.targetDir, "dist", "bin", "loopsync-mcp.js"),
      "#!/usr/bin/env node\n"
    );
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function makeSourceRepo(dir: string, versions: string[]): Promise<string> {
  const repo = join(dir, "source");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "t"]);
  await git(repo, ["config", "user.email", "t@t"]);
  await writeFixture(repo, "package.json", JSON.stringify({ name: "fixture", version: "0.0.0" }));
  for (const version of versions) {
    await writeFixture(repo, "version.txt", `${version}\n`);
    await git(repo, ["add", "-A"]);
    await gitCommit(repo, version);
    await git(repo, ["tag", version]);
  }
  await git(repo, ["tag", "nightly"]);
  await git(repo, ["tag", "v9.9.9-rc.1"]);
  return repo;
}

function testEnv(home: string, source?: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    LOOPSYNC_HOME: home,
    LOOPSYNC_BIN_DIR: join(home, "bin"),
    ...(source ? { LOOPSYNC_UPDATE_SOURCE: source } : {}),
    PATH: "",
    ...extra,
  };
}

async function seedState(
  home: string,
  source: string,
  current: string,
  previous: string[] = []
): Promise<void> {
  await writeUpdateState(home, {
    ...emptyUpdateState(),
    source,
    current,
    previous,
  });
}

describe("update versions", () => {
  it("parses strict semver only and picks the highest tag", () => {
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver("01.2.3")).toBeNull();
    expect(parseSemver("1.2")).toBeNull();
    expect(parseSemver("v1.2.3-rc.1")).toBeNull();

    expect(normalizeTag("0.2.0")).toBe("v0.2.0");
    expect(normalizeTag("v0.2.0")).toBe("v0.2.0");
    expect(normalizeTag("0.2")).toBeNull();

    expect(pickLatestTag(["nightly", "v1.2.0", "v1.10.0", "v9.9.9-rc.1", "v1.9.9"])).toBe(
      "v1.10.0"
    );
    expect(pickLatestTag(["nightly"])).toBeNull();
  });

  it("validates the auto mode", () => {
    expect(autoUpdateMode({})).toBe("on");
    expect(autoUpdateMode({ LOOPSYNC_AUTO_UPDATE: "check-only" })).toBe("check-only");
    expect(() => autoUpdateMode({ LOOPSYNC_AUTO_UPDATE: "sometimes" })).toThrow(
      /LOOPSYNC_AUTO_UPDATE/
    );
  });
});

describe("update install", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-update-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("discovers tags and extracts a release from a real source repo", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const logPath = join(home, "update.log");

    await ensureSourceGit(home, source, logPath);
    expect(await listVersionTags(home)).toEqual([V2, V1]);

    const target = join(dir, "extracted");
    await extractTag(sourceGitPath(home), V2, target, logPath);
    expect((await readFile(join(target, "version.txt"), "utf8")).trim()).toBe(V2);
    expect(await readFile(logPath, "utf8")).toContain(`git archive ${V2}`);
  });

  it("reports an available tag and records seen time without installing", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);

    const result = await runUpdate(
      { check: true },
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );

    expect(result).toEqual({ status: "available", current: V1, latest: V2 });
    const state = await readUpdateState(home);
    expect(state.available).toBe(V2);
    expect(state.lastCheckAt).toBeTruthy();
    expect(state.seen[V2]).toBeTruthy();
    expect(await fileExists(releaseDirectory(home, V2))).toBe(false);
  });

  it("waits for the cooldown, then installs on a later auto run", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    const builds: string[] = [];

    await runUpdate({ check: true }, { env, buildRelease: fakeBuild(builds), smokeTest: passSmoke });
    const waiting = await runUpdate(
      { auto: true },
      { env, buildRelease: fakeBuild(builds), smokeTest: passSmoke }
    );
    expect(waiting.status).toBe("waiting");
    expect(waiting.latest).toBe(V2);
    expect(Date.parse(waiting.installAfter ?? "")).toBeGreaterThan(Date.now());
    expect(builds).toEqual([]);

    const installed = await runUpdate(
      { auto: true },
      {
        env: { ...env, LOOPSYNC_UPDATE_COOLDOWN_HOURS: "0" },
        buildRelease: fakeBuild(builds),
        smokeTest: passSmoke,
      }
    );
    expect(installed).toMatchObject({
      status: "installed",
      from: V1,
      to: V2,
    });
    expect(installed.note).toContain("restart running agent sessions");
    expect(builds).toEqual([V2]);

    const state = await readUpdateState(home);
    expect(state.current).toBe(V2);
    expect(state.previous).toEqual([V1]);
    expect(await readlink(currentLinkPath(home))).toBe(join("releases", V2));
    expect(await readlink(join(home, "bin", "loopsync"))).toBe(
      join(home, "current", "dist", "bin", "loopsync.js")
    );
  });

  it("honors check-only, off, and the skip list", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    const builds: string[] = [];

    const checkOnly = await runUpdate(
      { auto: true },
      {
        env: { ...env, LOOPSYNC_AUTO_UPDATE: "check-only" },
        buildRelease: fakeBuild(builds),
        smokeTest: passSmoke,
      }
    );
    expect(checkOnly.status).toBe("available");
    expect(builds).toEqual([]);

    const off = await runUpdate(
      { auto: true },
      {
        env: { LOOPSYNC_HOME: home, LOOPSYNC_AUTO_UPDATE: "off" },
        buildRelease: fakeBuild(builds),
        smokeTest: passSmoke,
      }
    );
    expect(off).toEqual({ status: "disabled" });

    await seedState(home, source, V1);
    const state = await readUpdateState(home);
    state.skip = [V2];
    await writeUpdateState(home, state);
    const skipped = await runUpdate(
      { auto: true },
      { env, buildRelease: fakeBuild(builds), smokeTest: passSmoke }
    );
    expect(skipped.status).toBe("skipped");
    expect(builds).toEqual([]);
  });

  it("returns busy for a fresh lock and clears a stale lock", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    await mkdir(home, { recursive: true });
    await writeFile(updateLockPath(home), "{}\n");

    const busy = await runUpdate(
      { check: true },
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );
    expect(busy).toEqual({ status: "busy" });

    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(updateLockPath(home), old, old);
    const result = await runUpdate(
      { check: true },
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );
    expect(result.status).toBe("available");
    expect(await fileExists(updateLockPath(home))).toBe(false);
  });

  it("acquires and releases the lock, and refuses a second holder", async () => {
    const home = join(dir, "home");
    const lock = await acquireUpdateLock(home);
    expect(lock).not.toBeNull();
    expect(await acquireUpdateLock(home)).toBeNull();
    await lock?.release();
    expect(await fileExists(updateLockPath(home))).toBe(false);
  });

  it("installs a newer tag, swaps current atomically, and keeps two previous releases", async () => {
    const source = await makeSourceRepo(dir, [V1, V2, V3, V4, V5]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    for (const tag of [V1, V2, V3, V4]) {
      await mkdir(releaseDirectory(home, tag), { recursive: true });
    }
    await seedState(home, source, V4, [V3, V2, V1]);
    await switchCurrent(home, V4);

    const result = await runUpdate(
      {},
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );
    expect(result.status).toBe("installed");

    const state = await readUpdateState(home);
    expect(state.current).toBe(V5);
    expect(state.previous).toEqual([V4, V3]);
    expect(await readlink(currentLinkPath(home))).toBe(join("releases", V5));

    const releases = (await readdir(join(home, "releases"))).sort();
    expect(releases).toEqual([V3, V4, V5]);
  });

  it("never lists the installed tag in previous when reinstalling the current tag", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    // current V2 has no release directory, so the manual update rebuilds it.
    await seedState(home, source, V2, [V1]);

    const result = await runUpdate(
      { version: V2 },
      {
        env,
        buildRelease: fakeBuild(),
        smokeTest: async ({ releaseDir }) => {
          await access(releaseDir);
        },
      }
    );
    expect(result).toMatchObject({ status: "installed", from: V2, to: V2 });

    const state = await readUpdateState(home);
    expect(state.current).toBe(V2);
    expect(state.previous).toEqual([V1]);
  });

  it("allows a manual pinned downgrade and dedupes previous", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    await mkdir(releaseDirectory(home, V2), { recursive: true });
    await seedState(home, source, V2);
    await switchCurrent(home, V2);

    const result = await runUpdate(
      { version: V1.slice(1) },
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );
    expect(result).toMatchObject({ status: "installed", from: V2, to: V1 });

    const state = await readUpdateState(home);
    expect(state.current).toBe(V1);
    expect(state.previous).toEqual([V2]);
  });

  it("leaves current unchanged and removes the tmp dir when the smoke test fails", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    await mkdir(releaseDirectory(home, V1), { recursive: true });
    await seedState(home, source, V1);
    await switchCurrent(home, V1);

    const smokeTest: SmokeTest = async ({ tag }) => {
      if (tag === V2) {
        throw new Error("boom");
      }
    };

    await expect(
      runUpdate({}, { env, buildRelease: fakeBuild(), smokeTest })
    ).rejects.toThrow(new RegExp(`Current version ${V1} is unchanged`));

    expect(await readlink(currentLinkPath(home))).toBe(join("releases", V1));
    const state = await readUpdateState(home);
    expect(state.current).toBe(V1);
    const releases = await readdir(join(home, "releases"));
    expect(releases).toEqual([V1]);
  });

  it("creates shims and does not overwrite a regular file", async () => {
    const source = await makeSourceRepo(dir, [V1, V2]);
    const home = join(dir, "home");
    const env = testEnv(home, source);
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "loopsync"), "custom launcher\n");

    const result = await runUpdate(
      {},
      { env, buildRelease: fakeBuild(), smokeTest: passSmoke }
    );

    expect(result.status).toBe("installed");
    expect((result.warnings ?? []).join("\n")).toContain("regular file");
    expect(await readFile(join(bin, "loopsync"), "utf8")).toBe("custom launcher\n");
    const mcpShim = await lstat(join(bin, "loopsync-mcp"));
    expect(mcpShim.isSymbolicLink()).toBe(true);
    expect(await readlink(join(bin, "loopsync-mcp"))).toBe(
      join(home, "current", "dist", "bin", "loopsync-mcp.js")
    );
  });

  it("rolls back to the newest previous release and skips it for auto update", async () => {
    const home = join(dir, "home");
    const env = testEnv(home);
    for (const tag of [V1, V2]) {
      await mkdir(releaseDirectory(home, tag), { recursive: true });
    }
    await seedState(home, "https://example.test/loopsync.git", V2, [V1]);
    await switchCurrent(home, V2);

    const result = await runRollback({}, { env, smokeTest: passSmoke });
    expect(result).toEqual({ status: "rolled-back", from: V2, to: V1 });
    expect(await readlink(currentLinkPath(home))).toBe(join("releases", V1));

    const state = await readUpdateState(home);
    expect(state.current).toBe(V1);
    expect(state.previous[0]).toBe(V2);
    expect(state.skip).toContain(V2);
  });

  it("refuses a rollback when the target release is missing", async () => {
    const home = join(dir, "home");
    const env = testEnv(home);
    await mkdir(releaseDirectory(home, V2), { recursive: true });
    await seedState(home, "https://example.test/loopsync.git", V2, [V1]);
    await switchCurrent(home, V2);

    await expect(runRollback({}, { env, smokeTest: passSmoke })).rejects.toThrow(
      /is not installed/
    );
    expect(await readlink(currentLinkPath(home))).toBe(join("releases", V2));
  });
});

describe("background update check", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-update-bg-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  function spawned(): {
    spawn: BackgroundSpawn;
    calls: Array<{ command: string; args: readonly string[]; options: unknown }>;
    child: { unref: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  } {
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
    const child = { unref: vi.fn(), on: vi.fn() };
    const spawn = ((command, args, options) => {
      calls.push({ command, args, options });
      return child;
    }) as BackgroundSpawn;
    return { spawn, calls, child };
  }

  it("skips worker, CI, off, and a recent check", async () => {
    const home = join(dir, "home");
    const cliPath = join(home, "loopsync.js");
    const cases: NodeJS.ProcessEnv[] = [
      { LOOPSYNC_HOME: home, LOOPSYNC_WORKER: "1" },
      { LOOPSYNC_HOME: home, CI: "true" },
      { LOOPSYNC_HOME: home, LOOPSYNC_AUTO_UPDATE: "off" },
    ];
    for (const env of cases) {
      const fake = spawned();
      await maybeStartBackgroundUpdate({ env, home, cliPath, spawn: fake.spawn });
      expect(fake.calls).toEqual([]);
    }

    await writeUpdateState(home, {
      ...emptyUpdateState(),
      lastCheckAt: new Date().toISOString(),
    });
    const recent = spawned();
    await maybeStartBackgroundUpdate({
      env: { LOOPSYNC_HOME: home },
      home,
      cliPath,
      spawn: recent.spawn,
    });
    expect(recent.calls).toEqual([]);
  });

  it("spawns a detached update with the log as stdio and never waits", async () => {
    const home = join(dir, "home");
    const cliPath = join(home, "loopsync.js");
    const fake = spawned();

    await maybeStartBackgroundUpdate({
      env: { LOOPSYNC_HOME: home },
      home,
      cliPath,
      spawn: fake.spawn,
    });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.command).toBe(process.execPath);
    expect(fake.calls[0]?.args).toEqual([cliPath, "update", "--auto", "--json"]);
    expect(fake.calls[0]?.options).toMatchObject({ detached: true });
    expect(fake.child.unref).toHaveBeenCalledOnce();
    expect(fake.child.on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(defaultUpdateCliPath()).toMatch(/dist[\\/]bin[\\/]loopsync\.js$/);
  });

  it("never throws when spawning fails", async () => {
    const home = join(dir, "home");
    const spawn = (() => {
      throw new Error("spawn failed");
    }) as unknown as BackgroundSpawn;
    await expect(
      maybeStartBackgroundUpdate({
        env: { LOOPSYNC_HOME: home },
        home,
        cliPath: join(home, "loopsync.js"),
        spawn,
      })
    ).resolves.toBeUndefined();
  });

  it("uses the configured home for the log", async () => {
    const home = join(dir, "custom-home");
    await writeUpdateState(home, emptyUpdateState());
    const fake = spawned();
    await maybeStartBackgroundUpdate({
      env: { LOOPSYNC_HOME: home },
      home,
      cliPath: join(home, "loopsync.js"),
      spawn: fake.spawn,
    });
    expect(await fileExists(join(home, "update.log"))).toBe(true);
  });
});

describe("version module", () => {
  it("reads the package.json version at runtime", async () => {
    const packageVersion = (
      JSON.parse(await readFile(join(packageRoot(), "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(VERSION).toBe(packageVersion);
    expect(updateHome({ LOOPSYNC_HOME: "/tmp/ls-home" })).toBe("/tmp/ls-home");
  });
});
