import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { loadLoopsyncConfig } from "../adapters/detector.js";
import { gitOutput } from "../git/drift.js";
import { updateHome } from "../update/state.js";

/** Machine-wide list of repos that use loopsync: `<loopsync home>/repos.json`. */
export const REGISTRY_SCHEMA_VERSION = 1 as const;

const registryEntrySchema = z.object({
  root: z.string().min(1),
  firstSeen: z.string().min(1),
  lastSeen: z.string().min(1),
});

const registrySchema = z.object({
  schema: z.literal(REGISTRY_SCHEMA_VERSION),
  repos: z.array(registryEntrySchema),
});

export type RegistryEntry = z.infer<typeof registryEntrySchema>;
export type Registry = z.infer<typeof registrySchema>;

export interface RegisterRepoOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(updateHome(env), "repos.json");
}

function emptyRegistry(): Registry {
  return { schema: REGISTRY_SCHEMA_VERSION, repos: [] };
}

/**
 * Read the registry. A missing, unreadable, or invalid file gives an empty registry. Never throws.
 */
export async function readRegistry(env: NodeJS.ProcessEnv = process.env): Promise<Registry> {
  let raw: string;
  try {
    raw = await readFile(registryPath(env), "utf8");
  } catch {
    return emptyRegistry();
  }
  try {
    const parsed = registrySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : emptyRegistry();
  } catch {
    return emptyRegistry();
  }
}

/** `<root>` for a path inside `<root>/.loopsync/worktrees/<id>`, else the path itself. */
function stripWorktreePrefix(path: string): string {
  const marker = `${sep}.loopsync${sep}worktrees${sep}`;
  const index = path.indexOf(marker);
  if (index > 0) return path.slice(0, index);
  if (path.endsWith(`${sep}.loopsync${sep}worktrees`)) {
    return path.slice(0, -`${sep}.loopsync${sep}worktrees`.length);
  }
  return path;
}

/**
 * The main checkout root for `repoRoot`. A linked worktree resolves to the root that holds the
 * shared `.git` directory; without git, a `.loopsync/worktrees/` path resolves by prefix.
 */
export async function resolveMainRoot(repoRoot: string): Promise<string> {
  const byPrefix = stripWorktreePrefix(resolve(repoRoot));
  try {
    const commonDir = (
      await gitOutput(byPrefix, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).trim();
    if (commonDir && basename(commonDir) === ".git") {
      return stripWorktreePrefix(dirname(commonDir));
    }
  } catch {
    // Not a git repo or git missing: keep the prefix rule.
  }
  return byPrefix;
}

async function writeRegistryAtomic(target: string, registry: Registry): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(registry, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Add the repo to the machine-wide registry, or update its `lastSeen`. Skips repos with
 * `telemetry.enabled: false`. A corrupt registry is replaced with a fresh one. Never throws.
 * Returns the written entry, or null when nothing was written.
 */
export async function registerRepo(
  repoRoot: string,
  options: RegisterRepoOptions = {}
): Promise<RegistryEntry | null> {
  try {
    const env = options.env ?? process.env;
    const now = (options.now ?? (() => new Date()))().toISOString();
    const root = await resolveMainRoot(repoRoot);
    let enabled = true;
    try {
      enabled = (await loadLoopsyncConfig(root))?.telemetry?.enabled ?? true;
    } catch {
      // Invalid config: keep the default.
    }
    if (!enabled) return null;

    const registry = await readRegistry(env);
    let entry = registry.repos.find((repo) => repo.root === root);
    if (entry) {
      entry.lastSeen = now;
    } else {
      entry = { root, firstSeen: now, lastSeen: now };
      registry.repos.push(entry);
    }
    await writeRegistryAtomic(registryPath(env), registry);
    return entry;
  } catch {
    // The registry never fails the caller.
    return null;
  }
}
