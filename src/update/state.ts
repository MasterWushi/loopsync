import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import { gitOutput } from "../git/drift.js";
import { writeFileAtomic } from "../state/store.js";
import { UpdateError } from "./errors.js";

export const updateStateSchema = z.object({
  source: z.string().default(""),
  current: z.string().optional(),
  /** Installed tags, newest first. */
  previous: z.array(z.string()).default([]),
  lastCheckAt: z.string().optional(),
  /** First time each tag was seen, as an ISO timestamp. */
  seen: z.record(z.string(), z.string()).default({}),
  /** Tags auto update must not install (explicit rollbacks). */
  skip: z.array(z.string()).default([]),
  available: z.string().optional(),
});

export type UpdateState = z.infer<typeof updateStateSchema>;

export function emptyUpdateState(): UpdateState {
  return { source: "", previous: [], seen: {}, skip: [] };
}

export function updateHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LOOPSYNC_HOME?.trim();
  return override || join(homedir(), ".local", "share", "loopsync");
}

export function updateBinDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.LOOPSYNC_BIN_DIR?.trim();
  return override || join(homedir(), ".local", "bin");
}

export function sourceGitPath(home: string): string {
  return join(home, "source.git");
}

export function releasesDirectory(home: string): string {
  return join(home, "releases");
}

export function currentLinkPath(home: string): string {
  return join(home, "current");
}

export function updateStatePath(home: string): string {
  return join(home, "state.json");
}

export function updateLogPath(home: string): string {
  return join(home, "update.log");
}

export async function readUpdateState(home: string): Promise<UpdateState> {
  let raw: string;
  try {
    raw = await readFile(updateStatePath(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyUpdateState();
    }
    throw error;
  }
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    throw new UpdateError(
      `${updateStatePath(home)} is not valid JSON (${error instanceof Error ? error.message : String(error)}).`
    );
  }
  const parsed = updateStateSchema.safeParse(document);
  if (!parsed.success) {
    throw new UpdateError(
      `${updateStatePath(home)} has an invalid shape: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`
    );
  }
  return parsed.data;
}

export async function writeUpdateState(home: string, state: UpdateState): Promise<void> {
  await writeFileAtomic(updateStatePath(home), `${JSON.stringify(state, null, 2)}\n`);
}

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

const SEMVER_PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Strict `X.Y.Z` or `vX.Y.Z`. Prereleases and build metadata are rejected. */
export function parseSemver(value: string): Semver | null {
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function isVersionTag(tag: string): boolean {
  return /^v/.test(tag) && parseSemver(tag) !== null;
}

export function tagForSemver(semver: Semver): string {
  return `v${semver.major}.${semver.minor}.${semver.patch}`;
}

/** Accept `0.2.0` or `v0.2.0` and return `v0.2.0`, or null for anything else. */
export function normalizeTag(value: string): string | null {
  const semver = parseSemver(value);
  return semver ? tagForSemver(semver) : null;
}

export function versionFromTag(tag: string): string {
  return tag.replace(/^v/, "");
}

export function compareSemver(left: Semver, right: Semver): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/** Compare two tags/versions; invalid values sort below valid semver. */
export function compareTagVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a && b) {
    return compareSemver(a, b);
  }
  if (a && !b) {
    return 1;
  }
  if (!a && b) {
    return -1;
  }
  return left === right ? 0 : left.localeCompare(right);
}

/** Highest strict `vX.Y.Z` tag, or null when none matches. */
export function pickLatestTag(tags: readonly string[]): string | null {
  let latest: string | null = null;
  for (const tag of tags) {
    if (!isVersionTag(tag)) {
      continue;
    }
    if (latest === null || compareTagVersions(tag, latest) > 0) {
      latest = tag;
    }
  }
  return latest;
}

export type AutoUpdateMode = "on" | "check-only" | "off";

export function autoUpdateMode(env: NodeJS.ProcessEnv = process.env): AutoUpdateMode {
  const raw = env.LOOPSYNC_AUTO_UPDATE?.trim();
  if (!raw) {
    return "on";
  }
  if (raw === "on" || raw === "check-only" || raw === "off") {
    return raw;
  }
  throw new UpdateError(
    `LOOPSYNC_AUTO_UPDATE must be "on", "check-only", or "off" (got ${JSON.stringify(raw)}).`
  );
}

export function updateCooldownHours(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LOOPSYNC_UPDATE_COOLDOWN_HOURS?.trim();
  if (!raw) {
    return 24;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new UpdateError(
      `LOOPSYNC_UPDATE_COOLDOWN_HOURS must be a non-negative number (got ${JSON.stringify(raw)}).`
    );
  }
  return value;
}

/**
 * `LOOPSYNC_UPDATE_SOURCE`, then the last recorded source, then the `origin`
 * remote of the package checkout. Throws with all the ways to set it otherwise.
 */
export async function resolveUpdateSource(
  env: NodeJS.ProcessEnv,
  state: UpdateState,
  packageRootPath: string
): Promise<string> {
  const fromEnv = env.LOOPSYNC_UPDATE_SOURCE?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  if (state.source.trim()) {
    return state.source.trim();
  }
  try {
    const remote = (await gitOutput(packageRootPath, ["remote", "get-url", "origin"])).trim();
    if (remote) {
      return remote;
    }
  } catch {
    // The package root is not a git checkout, for example a release install.
  }
  throw new UpdateError(
    `No update source. Set LOOPSYNC_UPDATE_SOURCE, set "source" in ` +
      `${updateStatePath(updateHome(env))}, or run from a clone of the source repo with an origin remote.`
  );
}

/** First executable named `name` on the PATH value, or null. */
export async function findOnPath(name: string, pathValue: string): Promise<string | null> {
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not present or not executable; keep looking.
    }
  }
  return null;
}
