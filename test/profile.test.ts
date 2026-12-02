import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runProfile, type ProfileListResult } from "../src/actions/profile.js";
import { BUILTIN_PROFILES, mergedProfiles } from "../src/config/profiles.js";
import { profilesFileSchema, resolveRoles, rolesOverrideSchema } from "../src/config/roles.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const tempDirs: string[] = [];

async function tempHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await makeTempDir("loopsync-profile-");
  tempDirs.push(home);
  return { home, env: { LOOPSYNC_HOME: home } };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readProfilesFile(home: string): Promise<unknown> {
  return JSON.parse(await readFile(join(home, "profiles.json"), "utf8"));
}

async function listProfiles(env: NodeJS.ProcessEnv): Promise<ProfileListResult> {
  const result = await runProfile({ op: "list" }, env);
  if (result.op !== "list") throw new Error("expected a profile list result");
  return result;
}

describe("built-in profiles", () => {
  it("ships claude-deepseek, pi-deepseek, and opus with valid role overrides", () => {
    expect(Object.keys(BUILTIN_PROFILES).sort()).toEqual(["claude-deepseek", "opus", "pi-deepseek"]);
    for (const profile of Object.values(BUILTIN_PROFILES)) {
      expect(() => rolesOverrideSchema.parse(profile.roles)).not.toThrow();
      expect(() => profilesFileSchema.parse({ profiles: { builtin: profile } })).not.toThrow();
    }
  });

  it("keeps the opus builder off Claude models", () => {
    const builder = BUILTIN_PROFILES.opus?.roles.builder;
    expect(builder?.harness).toBe("claude");
    expect(builder?.model).toBe("deepseek-v4.1-flash");
  });

  it("overlays user profiles on the built-ins, with the user winning on a name clash", async () => {
    const { home } = await tempHome();
    await writeJson(join(home, "profiles.json"), {
      profiles: { opus: { description: "Mine" }, "all-claude": {} },
    });
    const file = profilesFileSchema.parse(await readProfilesFile(home));
    const merged = mergedProfiles(file);
    expect(Object.keys(merged).sort()).toEqual([
      "all-claude",
      "claude-deepseek",
      "opus",
      "pi-deepseek",
    ]);
    expect(merged.opus?.description).toBe("Mine");
    expect(merged.opus?.roles).toBeUndefined();
  });
});

describe("profile list", () => {
  it("lists the built-in profiles together with the user profiles", async () => {
    const { home, env } = await tempHome();
    await writeJson(join(home, "profiles.json"), { profiles: { "all-claude": {} } });

    const listed = await listProfiles(env);

    expect(listed).toMatchObject({ op: "list", active: null, path: join(home, "profiles.json") });
    expect(listed.profiles.map((profile) => profile.name)).toEqual([
      "all-claude",
      "claude-deepseek",
      "opus",
      "pi-deepseek",
    ]);
    expect(listed.profiles.filter((profile) => profile.builtin).map((profile) => profile.name)).toEqual([
      "claude-deepseek",
      "opus",
      "pi-deepseek",
    ]);
    expect(listed.profiles.find((profile) => profile.name === "all-claude")?.builtin).toBe(false);
  });

  it("marks a user profile that shadows a built-in name as not built-in", async () => {
    const { home, env } = await tempHome();
    await writeJson(join(home, "profiles.json"), {
      profiles: { opus: { description: "My own opus", roles: { builder: { model: "custom-model" } } } },
    });

    const listed = await listProfiles(env);

    expect(listed.profiles.find((profile) => profile.name === "opus")).toMatchObject({
      description: "My own opus",
      active: false,
      builtin: false,
    });
  });
});

describe("profile use", () => {
  it("activates a built-in profile and resolveRoles applies it", async () => {
    const { home, env } = await tempHome();

    const used = await runProfile({ op: "use", name: "claude-deepseek" }, env);

    expect(used).toEqual({
      op: "use",
      path: join(home, "profiles.json"),
      active: "claude-deepseek",
      previous: null,
    });
    expect((await readProfilesFile(home)) as { active?: string }).toMatchObject({
      active: "claude-deepseek",
    });
    const resolved = await resolveRoles({ env });
    expect(resolved.activeProfile).toBe("claude-deepseek");
    expect(resolved.roles.builder).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
    expect(resolved.roles.reviewer).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
    expect(resolved.roles.explore).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
    expect(resolved.roles.deslop).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
  });

  it("resolves the pi-deepseek built-in through resolveRoles", async () => {
    const { home, env } = await tempHome();
    await writeJson(join(home, "profiles.json"), { active: "pi-deepseek" });

    const resolved = await resolveRoles({ env });

    expect(resolved.activeProfile).toBe("pi-deepseek");
    expect(resolved.sources.builder).toBe("profile");
    expect(resolved.roles.builder).toMatchObject({
      harness: "pi",
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
    });
  });

  it("lets a user profile with a built-in name replace the built-in roles", async () => {
    const { home, env } = await tempHome();
    await writeJson(join(home, "profiles.json"), {
      active: "opus",
      profiles: { opus: { roles: { builder: { model: "custom-model" } } } },
    });

    const resolved = await resolveRoles({ env });

    // The user's opus entry wins, so the built-in opus worker roles are gone.
    expect(resolved.roles.builder).toMatchObject({ harness: "claude", model: "custom-model" });
    expect(resolved.roles.explore.harness).toBe("pi");
    expect(resolved.roles.orchestrator.model).toBe("claude-opus-5-5");
  });

  it("lists the merged profile names in the unknown-name error", async () => {
    const { env } = await tempHome();
    await expect(runProfile({ op: "use", name: "missing" }, env)).rejects.toThrow(
      /Unknown profile "missing"[\s\S]*claude-deepseek[\s\S]*opus[\s\S]*pi-deepseek/
    );
  });
});
