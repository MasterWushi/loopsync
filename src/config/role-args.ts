import { harnessNames } from "../harnesses/types.js";
import {
  roleNames,
  rolesOverrideSchema,
  type RoleFallback,
  type RoleHarness,
  type RoleName,
  type RoleOverride,
  type RolesOverride,
} from "./roles.js";

const ROLE_LIST = roleNames.join(", ");
const HARNESS_LIST = harnessNames.join(", ");

function invalid(entry: string): Error {
  return new Error(
    `Invalid role override ${JSON.stringify(entry)}. Use <role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]...`
  );
}

function isRoleName(value: string): value is RoleName {
  return (roleNames as readonly string[]).includes(value);
}

function isRoleHarness(value: string): value is RoleHarness {
  return (harnessNames as readonly string[]).includes(value);
}

/** Split `<harness>:<model>[@<provider>]` into its parts. The model keeps any later `:`. */
function parseTarget(target: string, role: RoleName): {
  harness: RoleHarness;
  model: string;
  provider?: string;
} {
  const colon = target.indexOf(":");
  if (colon < 0) {
    throw new Error(
      `Invalid target ${JSON.stringify(target)} for role "${role}". Use <harness>:<model>[@<provider>].`
    );
  }
  const harness = target.slice(0, colon).trim();
  if (!isRoleHarness(harness)) {
    throw new Error(`Unknown harness ${JSON.stringify(harness)} for role "${role}". Valid harnesses: ${HARNESS_LIST}.`);
  }
  let model = target.slice(colon + 1).trim();
  let provider: string | undefined;
  const at = model.lastIndexOf("@");
  if (at >= 0) {
    provider = model.slice(at + 1).trim();
    model = model.slice(0, at).trim();
    if (provider === "") {
      throw new Error(`The provider is empty for role "${role}". Use <model>@<provider>.`);
    }
  }
  if (model === "") {
    throw new Error(`The model is empty for role "${role}". Use <harness>:<model>.`);
  }
  return provider === undefined ? { harness, model } : { harness, model, provider };
}

/**
 * Parse one or more `--role` values:
 * `<role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]...`.
 *
 * The same role must not appear twice. An unknown role or harness, an empty model or
 * provider, a malformed target, and an unexpected comma segment all fail.
 */
export function parseRoleArgs(values: string[]): RolesOverride {
  const result: RolesOverride = {};
  for (const raw of values) {
    const entry = raw.trim();
    if (entry === "") {
      throw new Error(
        "The role override is empty. Use <role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]..."
      );
    }
    const equals = entry.indexOf("=");
    if (equals < 0) throw invalid(entry);
    const roleName = entry.slice(0, equals).trim();
    if (roleName === "") throw invalid(entry);
    if (!isRoleName(roleName)) {
      throw new Error(`Unknown role ${JSON.stringify(roleName)}. Valid roles: ${ROLE_LIST}.`);
    }
    if (Object.prototype.hasOwnProperty.call(result, roleName)) {
      throw new Error(`Role "${roleName}" is set more than once. Set each role one time.`);
    }
    const segments = entry.slice(equals + 1).split(",");
    const primary = parseTarget(segments[0].trim(), roleName);
    const override: RoleOverride = {
      harness: primary.harness,
      model: primary.model,
      ...(primary.provider === undefined ? {} : { provider: primary.provider }),
    };
    if (segments.length > 1) {
      const fallback: RoleFallback[] = [];
      for (const segment of segments.slice(1)) {
        const trimmed = segment.trim();
        if (!trimmed.startsWith("fallback=")) {
          throw new Error(
            `Invalid segment ${JSON.stringify(trimmed)} for role "${roleName}". Fallback entries start with "fallback=".`
          );
        }
        fallback.push(parseTarget(trimmed.slice("fallback=".length).trim(), roleName));
      }
      override.fallback = fallback;
    }
    result[roleName] = override;
  }
  return rolesOverrideSchema.parse(result);
}
