import { dropUnsupportedReasoningEffort } from "../harnesses/capabilities.js";
import type { HarnessCapabilities } from "../harnesses/types.js";
import {
  resolveRoles,
  type RoleConfig,
  type RoleHarness,
  type RoleOverride,
  type RolesOverride,
  type RoleSource,
} from "./roles.js";

/** Model id parts that mark a Claude model (docs/MASTER_SPEC.md Section 4). */
const CLAUDE_MODEL_PARTS = ["opus", "sonnet", "haiku", "fable"] as const;

const BUILDER_EXAMPLE = "--role builder=pi:deepseek-v4.1-flash";

/** True when a model id starts with `claude` or contains a Claude family name. */
export function isClaudeModel(model: string): boolean {
  const id = model.trim().toLowerCase();
  return id.startsWith("claude") || CLAUDE_MODEL_PARTS.some((part) => id.includes(part));
}

export interface ResolveBuilderRoleOptions {
  /** `roles` from the repo `loopsync.json` (layer 2). */
  repoRoles?: RolesOverride;
  /** Repo `harness.model`, kept for back-compat. It acts as the repo `roles.builder.model`. */
  harnessModel?: string;
  /** `--role` values, already parsed (layer 1). */
  cli?: RolesOverride;
  /** Legacy `wave` harness input. It sets only the builder harness and loses to `--role builder`. */
  harnessInput?: RoleHarness;
  env?: NodeJS.ProcessEnv;
}

export interface ResolveBuilderRoleResult {
  role: RoleConfig;
  /** Highest layer that set any builder field. */
  source: RoleSource;
}

/** Fold `harness.model` into the repo layer, unless the repo sets `roles.builder.model`. */
function repoLayerWithHarnessModel(
  repoRoles: RolesOverride | undefined,
  harnessModel: string | undefined
): RolesOverride | undefined {
  if (harnessModel === undefined) return repoRoles;
  const builder: RoleOverride = { ...repoRoles?.builder };
  if (builder.model === undefined) builder.model = harnessModel;
  return { ...repoRoles, builder };
}

/** Fail before any worker starts when the builder or one of its fallbacks uses Claude. */
function assertBuilderModelAllowed(role: RoleConfig, source: RoleSource): void {
  if (isClaudeModel(role.model)) {
    throw new Error(
      `The builder role must not use a Claude model. The resolved model ${JSON.stringify(role.model)} comes from the ${source} layer. Set another model, for example ${BUILDER_EXAMPLE}.`
    );
  }
  role.fallback?.forEach((fallback, index) => {
    if (isClaudeModel(fallback.model)) {
      throw new Error(
        `The builder role must not use a Claude fallback model. Fallback ${index + 1} uses ${JSON.stringify(fallback.model)} on harness "${fallback.harness}", from the ${source} layer. Set another model, for example ${BUILDER_EXAMPLE}.`
      );
    }
  });
}

/**
 * Resolve the builder role through `resolveRoles`, with the precedence in
 * docs/MASTER_SPEC.md Section 4: `--role` > repo `roles` > active profile > global config >
 * built-in defaults. `harness.model` maps to repo `roles.builder.model`. The legacy `wave`
 * `harness` input sets the builder harness only and loses to `--role builder=...`.
 */
export async function resolveBuilderRole(
  options: ResolveBuilderRoleOptions = {}
): Promise<ResolveBuilderRoleResult> {
  const resolved = await resolveRoles({
    env: options.env,
    repoRoles: repoLayerWithHarnessModel(options.repoRoles, options.harnessModel),
    cli: options.cli,
  });
  let role = resolved.roles.builder;
  if (options.harnessInput !== undefined && options.cli?.builder?.harness === undefined) {
    role = { ...role, harness: options.harnessInput };
  }
  assertBuilderModelAllowed(role, resolved.sources.builder);
  return { role, source: resolved.sources.builder };
}

export interface RoleCapabilitiesResult {
  role: RoleConfig;
  warnings: string[];
}

/**
 * Drop role fields the harness adapter does not support. The input role is not changed.
 * Each dropped field produces one warning.
 */
export function applyHarnessCapabilities(
  role: RoleConfig,
  capabilities: HarnessCapabilities
): RoleCapabilitiesResult {
  const next = { ...role };
  const warnings: string[] = [];
  const effort = dropUnsupportedReasoningEffort(capabilities, role.reasoningEffort, role.harness);
  if (effort.reasoningEffort === undefined) {
    delete next.reasoningEffort;
  } else {
    next.reasoningEffort = effort.reasoningEffort;
  }
  if (effort.warning !== undefined) warnings.push(effort.warning);
  return { role: next, warnings };
}
