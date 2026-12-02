import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { harnessNames } from "../harnesses/types.js";
import { writeJsonAtomic } from "../state/store.js";
import { updateHome } from "../update/state.js";
import { mergedProfiles } from "./profiles.js";

/** Roles resolved per docs/MASTER_SPEC.md Section 4. */
export const roleNames = ["orchestrator", "builder", "reviewer", "explore", "deslop"] as const;
export type RoleName = (typeof roleNames)[number];

export const authLanes = ["oauth_cli", "uds_proxy_key"] as const;
export type AuthLane = (typeof authLanes)[number];

export const sandboxModes = ["none", "native_readonly", "srt", "srt_readonly"] as const;
export type SandboxMode = (typeof sandboxModes)[number];

export const toolProfiles = ["orchestrator_minimal", "builder_scoped", "reviewer_readonly"] as const;
export type ToolProfile = (typeof toolProfiles)[number];

export type RoleHarness = (typeof harnessNames)[number];

export interface RoleFallback {
  harness: RoleHarness;
  model: string;
  provider?: string;
  sandbox?: SandboxMode;
}

export interface RoleConfig {
  harness: RoleHarness;
  model: string;
  provider?: string;
  /** Validated against the harness capabilities at launch time. */
  reasoningEffort?: string;
  auth: AuthLane;
  envStrip: string[];
  sandbox: SandboxMode;
  allowExtensions?: string[];
  toolProfile: ToolProfile;
  targetDurationSec?: number;
  maxRounds?: number;
  requireCrossVendorFromBuilder?: boolean;
  fallback?: RoleFallback[];
}

export type ResolvedRoles = Record<RoleName, RoleConfig>;

const fallbackSchema = z
  .object({
    harness: z.enum(harnessNames),
    model: z.string().min(1),
    provider: z.string().min(1).optional(),
    sandbox: z.enum(sandboxModes).optional(),
  })
  .strict();

/**
 * One layer's override for one role. Every field is optional; set fields win over lower layers.
 * Unknown fields are rejected. The retired `maxTurns` field is dropped so old config files still load.
 */
const roleOverrideObjectSchema = z
  .object({
    harness: z.enum(harnessNames).optional(),
    model: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    reasoningEffort: z.string().min(1).optional(),
    auth: z.enum(authLanes).optional(),
    envStrip: z.array(z.string().min(1)).optional(),
    sandbox: z.enum(sandboxModes).optional(),
    allowExtensions: z.array(z.string().min(1)).optional(),
    toolProfile: z.enum(toolProfiles).optional(),
    targetDurationSec: z.number().int().positive().optional(),
    maxRounds: z.number().int().positive().optional(),
    requireCrossVendorFromBuilder: z.boolean().optional(),
    fallback: z.array(fallbackSchema).optional(),
  })
  .strict();

export const roleOverrideSchema = z.preprocess((value) => {
  if (value && typeof value === "object" && !Array.isArray(value) && "maxTurns" in value) {
    const { maxTurns: _retired, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  return value;
}, roleOverrideObjectSchema);

export type RoleOverride = z.infer<typeof roleOverrideSchema>;

/** Partial role overrides keyed by role name (used by every layer above the defaults). */
export const rolesOverrideSchema = z
  .object({
    orchestrator: roleOverrideSchema.optional(),
    builder: roleOverrideSchema.optional(),
    reviewer: roleOverrideSchema.optional(),
    explore: roleOverrideSchema.optional(),
    deslop: roleOverrideSchema.optional(),
  })
  .strict();

export type RolesOverride = z.infer<typeof rolesOverrideSchema>;

/** `<home>/config.json`: global machine defaults. */
export const globalConfigSchema = z
  .object({
    roles: rolesOverrideSchema.optional(),
  })
  .strict();

export type GlobalConfig = z.infer<typeof globalConfigSchema>;

/** `<home>/profiles.json`: named profiles and the active one. */
export const profilesFileSchema = z
  .object({
    active: z.string().min(1).optional(),
    profiles: z
      .record(
        z.string().min(1),
        z.object({ description: z.string().optional(), roles: rolesOverrideSchema.optional() }).strict()
      )
      .default({}),
  })
  .strict();

export type ProfilesFile = z.infer<typeof profilesFileSchema>;

/** `<home>/models.json`: optional model catalog, keyed by model id. */
export const modelCatalogSchema = z
  .object({
    models: z.record(z.string().min(1), z.record(z.string(), z.unknown())).default({}),
  })
  .passthrough();

export type ModelCatalog = z.infer<typeof modelCatalogSchema>;

const CLAUDE_ENV_STRIP = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const CODEX_ENV_STRIP = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const BUILDER_MODEL = "deepseek-v4.1-flash";
const BUILDER_PROVIDER = "opencode-go";

/** Built-in defaults: the lowest layer. Returns a fresh copy on every call. */
export function defaultRoles(): ResolvedRoles {
  const piWorker = (toolProfile: ToolProfile): RoleConfig => ({
    harness: "pi",
    model: BUILDER_MODEL,
    provider: BUILDER_PROVIDER,
    auth: "oauth_cli",
    envStrip: [],
    sandbox: "none",
    toolProfile,
  });
  return {
    orchestrator: {
      harness: "claude",
      model: "claude-opus-5-5",
      auth: "oauth_cli",
      envStrip: [...CLAUDE_ENV_STRIP],
      sandbox: "none",
      toolProfile: "orchestrator_minimal",
    },
    builder: {
      harness: "claude",
      model: BUILDER_MODEL,
      auth: "oauth_cli",
      envStrip: [],
      sandbox: "none",
      toolProfile: "builder_scoped",
      fallback: [{ harness: "pi", model: BUILDER_MODEL, provider: BUILDER_PROVIDER }],
    },
    reviewer: {
      harness: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
      auth: "oauth_cli",
      envStrip: [...CODEX_ENV_STRIP],
      sandbox: "native_readonly",
      toolProfile: "reviewer_readonly",
      fallback: [{ harness: "pi", model: BUILDER_MODEL, provider: BUILDER_PROVIDER }],
    },
    explore: piWorker("reviewer_readonly"),
    deslop: piWorker("builder_scoped"),
  };
}

export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(updateHome(env), "config.json");
}

export function profilesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(updateHome(env), "profiles.json");
}

export function modelCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(updateHome(env), "models.json");
}

async function readOptionalJson<S extends z.ZodTypeAny>(
  filePath: string,
  schema: S
): Promise<z.infer<S> | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid data in ${filePath}: ${issues}`);
  }
  return result.data;
}

export async function readGlobalConfig(env: NodeJS.ProcessEnv = process.env): Promise<GlobalConfig> {
  return (await readOptionalJson(globalConfigPath(env), globalConfigSchema)) ?? {};
}

export async function writeGlobalConfig(
  config: GlobalConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const target = globalConfigPath(env);
  await writeJsonAtomic(target, globalConfigSchema.parse(config));
  return target;
}

export async function readProfiles(env: NodeJS.ProcessEnv = process.env): Promise<ProfilesFile> {
  return (await readOptionalJson(profilesPath(env), profilesFileSchema)) ?? { profiles: {} };
}

export async function writeProfiles(
  profiles: ProfilesFile,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const target = profilesPath(env);
  await writeJsonAtomic(target, profilesFileSchema.parse(profiles));
  return target;
}

export async function readModelCatalog(env: NodeJS.ProcessEnv = process.env): Promise<ModelCatalog | null> {
  return readOptionalJson(modelCatalogPath(env), modelCatalogSchema);
}

/** Apply override layers from lowest to highest precedence. Set fields replace lower values. */
export function mergeRoleLayers(base: ResolvedRoles, layers: Array<RolesOverride | undefined>): ResolvedRoles {
  const result = { ...base };
  for (const layer of layers) {
    if (!layer) continue;
    for (const role of roleNames) {
      const override = layer[role];
      if (!override) continue;
      const defined = Object.fromEntries(
        Object.entries(override).filter(([, value]) => value !== undefined)
      ) as Partial<RoleConfig>;
      result[role] = { ...result[role], ...defined };
    }
  }
  return result;
}

export interface ResolveRolesOptions {
  /** Highest layer: one-off CLI override. */
  cli?: RolesOverride;
  /** `roles` from the repo's loopsync.json. */
  repoRoles?: RolesOverride;
  env?: NodeJS.ProcessEnv;
}

export type RoleSource = "cli" | "repo" | "profile" | "config" | "default";

export interface ResolveRolesResult {
  roles: ResolvedRoles;
  /** Highest layer that set any field of each role. */
  sources: Record<RoleName, RoleSource>;
  activeProfile: string | null;
  catalog: ModelCatalog | null;
}

/**
 * Resolve every role. Precedence, highest first: CLI override > repo loopsync.json `roles` >
 * active profile in `<home>/profiles.json` > `<home>/config.json` > built-in defaults.
 */
export async function resolveRoles(options: ResolveRolesOptions = {}): Promise<ResolveRolesResult> {
  const env = options.env ?? process.env;
  const [globalConfig, profiles, catalog] = await Promise.all([
    readGlobalConfig(env),
    readProfiles(env),
    readModelCatalog(env),
  ]);
  const activeProfile = profiles.active ?? null;
  let profileRoles: RolesOverride | undefined;
  if (activeProfile !== null) {
    const merged = mergedProfiles(profiles);
    if (!Object.hasOwn(merged, activeProfile)) {
      throw new Error(`Active profile ${JSON.stringify(activeProfile)} is not defined in ${profilesPath(env)}.`);
    }
    profileRoles = merged[activeProfile]?.roles;
  }
  const ordered: Array<[RoleSource, RolesOverride | undefined]> = [
    ["config", globalConfig.roles],
    ["profile", profileRoles],
    ["repo", options.repoRoles],
    ["cli", options.cli],
  ];
  const roles = mergeRoleLayers(
    defaultRoles(),
    ordered.map(([, layer]) => layer)
  );
  const sources = Object.fromEntries(roleNames.map((role) => [role, "default"])) as Record<RoleName, RoleSource>;
  for (const [source, layer] of ordered) {
    for (const role of roleNames) {
      if (layer?.[role] && Object.keys(layer[role]).length > 0) sources[role] = source;
    }
  }
  return { roles, sources, activeProfile, catalog };
}
