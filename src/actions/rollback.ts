import { lstat } from "node:fs/promises";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import { VERSION } from "../version.js";
import { UpdateError } from "../update/errors.js";
import {
  defaultSmokeTest,
  releaseDirectory,
  switchCurrent,
  type SmokeTest,
} from "../update/install.js";
import { acquireUpdateLock } from "../update/lock.js";
import {
  normalizeTag,
  readUpdateState,
  updateHome,
  versionFromTag,
  writeUpdateState,
} from "../update/state.js";

export const rollbackInputSchema = z
  .object({
    to: z.string().min(1).optional(),
  })
  .strict();

export interface RollbackResult {
  status: "busy" | "up-to-date" | "rolled-back";
  from?: string;
  to?: string;
}

export interface RollbackDeps {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  smokeTest?: SmokeTest;
  pid?: number;
}

async function exists(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    return stats.isDirectory() || stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Switch `current` to a previous release and keep auto update from reinstalling it. */
export async function runRollback(
  input: z.infer<typeof rollbackInputSchema>,
  deps: RollbackDeps = {}
): Promise<RollbackResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const pid = deps.pid ?? process.pid;
  const smokeTest = deps.smokeTest ?? defaultSmokeTest;
  const home = updateHome(env);
  const lock = await acquireUpdateLock(home, now.getTime());
  if (!lock) {
    return { status: "busy" };
  }

  try {
    const state = await readUpdateState(home);
    const from = state.current ?? `v${VERSION}`;
    const requested = input.to === undefined ? state.previous[0] : normalizeTag(input.to);
    if (!requested) {
      throw new UpdateError(
        input.to === undefined
          ? "No previous release is recorded; pass to with a tag from releases/."
          : `Invalid release tag ${JSON.stringify(input.to)}; use vX.Y.Z.`
      );
    }
    const target = requested;
    const release = releaseDirectory(home, target);
    if (!(await exists(release))) {
      throw new UpdateError(`Release ${target} is not installed at ${release}; nothing was changed.`);
    }

    try {
      await smokeTest({ tag: target, version: versionFromTag(target), releaseDir: release, env });
    } catch (error) {
      throw new UpdateError(
        `Rollback to ${target} failed its smoke test: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          `Current version ${from} is unchanged.`
      );
    }
    if (target === state.current) {
      return { status: "up-to-date", from, to: target };
    }

    await switchCurrent(home, target, pid);
    state.previous = [
      from,
      ...state.previous.filter((entry) => entry !== from && entry !== target),
    ];
    state.current = target;
    state.skip = [...new Set([...state.skip, from])];
    state.available = undefined;
    await writeUpdateState(home, state);

    return { status: "rolled-back", from, to: target };
  } finally {
    await lock.release();
  }
}

export const rollbackAction = defineAction({
  name: "rollback",
  description:
    "Switch back to a previously installed loopsync release (default: the newest previous one). " +
    "The rolled-back-from tag is skipped by auto update.",
  inputSchema: rollbackInputSchema,
  async handler(input, _ctx): Promise<RollbackResult> {
    return runRollback(input);
  },
});
