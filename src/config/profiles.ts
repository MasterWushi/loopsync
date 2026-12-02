import { rolesOverrideSchema, type ProfilesFile, type RolesOverride } from "./roles.js";

export interface BuiltinProfile {
  description: string;
  roles: RolesOverride;
}

const DEEPSEEK_MODEL = "deepseek-v4.1-flash";
const OPENCODE_GO_PROVIDER = "opencode-go";

/**
 * Profiles shipped in code. `loopsync profile list` shows them next to the user's
 * `<loopsync home>/profiles.json` entries, and the user file wins on a name clash.
 */
export const BUILTIN_PROFILES: Record<string, BuiltinProfile> = {
  "claude-deepseek": {
    description: "Builder, explore, deslop, and reviewer on Claude Code with deepseek-v4.1-flash.",
    roles: {
      builder: { harness: "claude", model: DEEPSEEK_MODEL },
      explore: { harness: "claude", model: DEEPSEEK_MODEL },
      deslop: { harness: "claude", model: DEEPSEEK_MODEL },
      reviewer: { harness: "claude", model: DEEPSEEK_MODEL },
    },
  },
  "pi-deepseek": {
    description: "Builder, explore, deslop, and reviewer on pi with deepseek-v4.1-flash via opencode-go.",
    roles: {
      builder: { harness: "pi", model: DEEPSEEK_MODEL, provider: OPENCODE_GO_PROVIDER },
      explore: { harness: "pi", model: DEEPSEEK_MODEL, provider: OPENCODE_GO_PROVIDER },
      deslop: { harness: "pi", model: DEEPSEEK_MODEL, provider: OPENCODE_GO_PROVIDER },
      reviewer: { harness: "pi", model: DEEPSEEK_MODEL, provider: OPENCODE_GO_PROVIDER },
    },
  },
  opus: {
    description:
      "Orchestrator and reviewer on Claude Opus; builder, explore, and deslop on Claude Code with deepseek-v4.1-flash.",
    roles: {
      orchestrator: { harness: "claude", model: "claude-opus-5-5" },
      reviewer: { harness: "claude", model: "claude-opus-5-5" },
      // The builder must not use a Claude model, so workers stay on DeepSeek.
      builder: { harness: "claude", model: DEEPSEEK_MODEL },
      explore: { harness: "claude", model: DEEPSEEK_MODEL },
      deslop: { harness: "claude", model: DEEPSEEK_MODEL },
    },
  },
};

let builtinsValidated = false;

/** Parse every built-in profile through the shared override schema. Runs once, lazily. */
function assertBuiltinProfiles(): void {
  if (builtinsValidated) return;
  for (const [name, profile] of Object.entries(BUILTIN_PROFILES)) {
    const result = rolesOverrideSchema.safeParse(profile.roles);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid built-in profile ${JSON.stringify(name)}: ${issues}`);
    }
  }
  builtinsValidated = true;
}

/**
 * Built-in profiles overlaid by the user's file: a user profile with the same name replaces
 * the built-in entry entirely.
 */
export function mergedProfiles(file: ProfilesFile): ProfilesFile["profiles"] {
  assertBuiltinProfiles();
  const merged: ProfilesFile["profiles"] = { ...BUILTIN_PROFILES, ...file.profiles };
  return merged;
}
