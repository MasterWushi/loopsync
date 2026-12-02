import { z } from "zod";
import { defineAction } from "./define-action.js";
import { BUILTIN_PROFILES, mergedProfiles } from "../config/profiles.js";
import { profilesPath, readProfiles, writeProfiles } from "../config/roles.js";

export const profileInputSchema = z
  .object({
    op: z.enum(["list", "use"]),
    name: z.string().min(1).optional(),
  })
  .strict();

export type ProfileInput = z.infer<typeof profileInputSchema>;

export interface ProfileListResult {
  op: "list";
  path: string;
  active: string | null;
  profiles: Array<{ name: string; description?: string; active: boolean; builtin: boolean }>;
}

export interface ProfileUseResult {
  op: "use";
  path: string;
  active: string;
  previous: string | null;
}

export type ProfileResult = ProfileListResult | ProfileUseResult;

/** List profiles or switch the active one. Reads and writes only `<loopsync home>/profiles.json`. */
export async function runProfile(
  input: ProfileInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<ProfileResult> {
  const path = profilesPath(env);
  const file = await readProfiles(env);
  const merged = mergedProfiles(file);
  const active = file.active ?? null;
  if (input.op === "list") {
    return {
      op: "list",
      path,
      active,
      profiles: Object.entries(merged)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, profile]) => ({
          name,
          ...(profile.description !== undefined ? { description: profile.description } : {}),
          active: name === active,
          builtin: Object.hasOwn(BUILTIN_PROFILES, name) && !Object.hasOwn(file.profiles, name),
        })),
    };
  }
  const name = input.name;
  if (name === undefined) {
    throw new Error("profile use needs a profile name: loopsync profile use <name>");
  }
  if (!Object.hasOwn(merged, name)) {
    const known = Object.keys(merged).sort();
    throw new Error(
      `Unknown profile ${JSON.stringify(name)}. ` +
        (known.length > 0 ? `Known profiles: ${known.join(", ")}. ` : "No profiles are defined. ") +
        `Define profiles in ${path}.`
    );
  }
  await writeProfiles({ ...file, active: name }, env);
  return { op: "use", path, active: name, previous: active };
}

export const profileAction = defineAction({
  name: "profile",
  description: "List role profiles or switch the active one (profile list, profile use <name>).",
  inputSchema: profileInputSchema,
  handler: async (input) => runProfile(input),
});
