import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { VERSION, packageRoot } from "../version.js";
import { UpdateError } from "../update/errors.js";
import {
  appendUpdateLog,
  defaultBuildRelease,
  defaultSmokeTest,
  ensureSourceGit,
  installRelease,
  listVersionTags,
  releaseDirectory,
  type BuildRelease,
  type SmokeTest,
} from "../update/install.js";
import { acquireUpdateLock } from "../update/lock.js";
import {
  autoUpdateMode,
  compareTagVersions,
  normalizeTag,
  pickLatestTag,
  readUpdateState,
  resolveUpdateSource,
  updateBinDir,
  updateCooldownHours,
  updateHome,
  updateLogPath,
  versionFromTag,
  writeUpdateState,
  type UpdateState,
} from "../update/state.js";

export const updateInputSchema = z
  .object({
    check: z.boolean().optional(),
    auto: z.boolean().optional(),
    version: z.string().min(1).optional(),
  })
  .strict();

export type UpdateStatus =
  | "busy"
  | "disabled"
  | "available"
  | "up-to-date"
  | "waiting"
  | "skipped"
  | "installed";

export interface UpdateResult {
  status: UpdateStatus;
  current?: string;
  latest?: string;
  from?: string;
  to?: string;
  installAfter?: string;
  warnings?: string[];
  note?: string;
}

export interface UpdateDeps {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Test seam: build a release from a fetched tag. */
  buildRelease?: BuildRelease;
  /** Test seam: validate a built or existing release. */
  smokeTest?: SmokeTest;
  pid?: number;
  packageRoot?: string;
}

export interface BackgroundUpdateOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cliPath?: string;
  now?: Date;
  /** Test seam for `child_process.spawn`. */
  spawn?: BackgroundSpawn;
}

export interface BackgroundChild {
  unref(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface BackgroundSpawnOptions {
  detached: boolean;
  stdio: ["ignore", number, number];
  env: NodeJS.ProcessEnv;
}

export type BackgroundSpawn = (
  command: string,
  args: readonly string[],
  options: BackgroundSpawnOptions
) => BackgroundChild;

const BACKGROUND_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** `dist/bin/loopsync.js` beside the running package. */
export function defaultUpdateCliPath(): string {
  return join(packageRoot(), "dist", "bin", "loopsync.js");
}

async function releaseIsUsable(
  home: string,
  tag: string,
  smokeTest: SmokeTest,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  try {
    await smokeTest({
      tag,
      version: versionFromTag(tag),
      releaseDir: releaseDirectory(home, tag),
      env,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Update or roll forward the local install. See README "Updates" for the rules:
 * strict tags only, a 24 h discovery wait for auto, and an explicit version pin
 * (including a downgrade) for manual runs.
 */
export async function runUpdate(
  input: z.infer<typeof updateInputSchema>,
  deps: UpdateDeps = {}
): Promise<UpdateResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const pid = deps.pid ?? process.pid;
  const buildRelease = deps.buildRelease ?? defaultBuildRelease;
  const smokeTest = deps.smokeTest ?? defaultSmokeTest;
  const mode = input.auto ? autoUpdateMode(env) : "on";
  if (input.auto && mode === "off") {
    return { status: "disabled" };
  }

  const home = updateHome(env);
  const lock = await acquireUpdateLock(home, now.getTime());
  if (!lock) {
    return { status: "busy" };
  }

  try {
    let state: UpdateState = await readUpdateState(home);
    const source = await resolveUpdateSource(env, state, deps.packageRoot ?? packageRoot());
    state.source = source;
    const logPath = updateLogPath(home);
    await ensureSourceGit(home, source, logPath);
    state.lastCheckAt = now.toISOString();
    await writeUpdateState(home, state);

    const tags = await listVersionTags(home);
    if (tags.length === 0) {
      throw new UpdateError(`No vX.Y.Z tags are available from ${source}.`);
    }
    for (const tag of tags) {
      if (state.seen[tag] === undefined) {
        state.seen[tag] = now.toISOString();
      }
    }
    const latest = pickLatestTag(tags);
    if (!latest) {
      throw new UpdateError(`No vX.Y.Z tags are available from ${source}.`);
    }

    let target = latest;
    if (input.version !== undefined) {
      const requested = normalizeTag(input.version);
      if (!requested || !tags.includes(requested)) {
        throw new UpdateError(
          `Version ${JSON.stringify(input.version)} is not available from ${source}.`
        );
      }
      target = requested;
    }

    const current = state.current ?? `v${VERSION}`;
    const newer = compareTagVersions(target, current) > 0;

    if (input.check || (input.auto && mode === "check-only")) {
      state.available = newer ? target : undefined;
      await writeUpdateState(home, state);
      return {
        status: newer ? "available" : "up-to-date",
        current,
        latest: target,
      };
    }

    if (input.auto) {
      if (state.skip.includes(target)) {
        state.available = newer ? target : undefined;
        await writeUpdateState(home, state);
        return { status: "skipped", latest: target };
      }
      if (!newer) {
        state.available = undefined;
        await writeUpdateState(home, state);
        return { status: "up-to-date", current, latest: target };
      }
      const seen = Date.parse(state.seen[target] ?? "");
      const cooldownMs = updateCooldownHours(env) * 60 * 60 * 1000;
      const installAt = Number.isFinite(seen) ? seen + cooldownMs : now.getTime();
      if (now.getTime() < installAt) {
        state.available = target;
        await writeUpdateState(home, state);
        return {
          status: "waiting",
          latest: target,
          installAfter: new Date(installAt).toISOString(),
        };
      }
    }

    if (
      target === current &&
      (await releaseIsUsable(home, target, smokeTest, env))
    ) {
      state.available = undefined;
      await writeUpdateState(home, state);
      return { status: "up-to-date", current, latest: target };
    }

    const warnings: string[] = [];
    await installRelease({
      home,
      binDir: updateBinDir(env),
      tag: target,
      from: current,
      state,
      env,
      buildRelease,
      smokeTest,
      pid,
      warnings,
    });
    state.available = undefined;
    await writeUpdateState(home, state);
    await appendUpdateLog(logPath, `\nInstalled ${target} (was ${current}).`);

    return {
      status: "installed",
      from: current,
      to: target,
      ...(warnings.length > 0 ? { warnings } : {}),
      note: `New sessions use ${target}; restart running agent sessions to load it.`,
    };
  } finally {
    await lock.release();
  }
}

/**
 * Best-effort daily check started by `loopsync-mcp`. Never throws, never writes to
 * stdout, and returns before the detached child does any work.
 */
export async function maybeStartBackgroundUpdate(
  options: BackgroundUpdateOptions = {}
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    if (env.LOOPSYNC_WORKER === "1") {
      return;
    }
    if (env.CI !== undefined) {
      return;
    }
    if (autoUpdateMode(env) === "off") {
      return;
    }
    const home = options.home ?? updateHome(env);
    const state = await readUpdateState(home);
    const now = options.now ?? new Date();
    if (state.lastCheckAt) {
      const lastCheck = Date.parse(state.lastCheckAt);
      if (Number.isFinite(lastCheck) && now.getTime() - lastCheck < BACKGROUND_CHECK_INTERVAL_MS) {
        return;
      }
    }

    await mkdir(home, { recursive: true });
    const logPath = updateLogPath(home);
    const handle = await open(logPath, "a");
    try {
      const spawnChild = options.spawn ?? (spawn as unknown as BackgroundSpawn);
      const child = spawnChild(
        process.execPath,
        [options.cliPath ?? defaultUpdateCliPath(), "update", "--auto", "--json"],
        {
          detached: true,
          stdio: ["ignore", handle.fd, handle.fd],
          env,
        }
      );
      child.on("error", () => {
        // The detached update reports failures in update.log.
      });
      child.unref();
    } finally {
      await handle.close();
    }
  } catch {
    // A background check must never affect the server.
  }
}

export const updateAction = defineAction({
  name: "update",
  description:
    "Install a newer loopsync release from the source repo. Checks daily from loopsync-mcp, waits " +
    "24 h after seeing a tag, and installs vX.Y.Z tags only. --check reports without installing.",
  inputSchema: updateInputSchema,
  async handler(input, _ctx): Promise<UpdateResult> {
    return runUpdate(input);
  },
});
