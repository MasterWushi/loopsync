import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_CAPABILITIES, CODEX_CAPABILITIES, PI_CAPABILITIES } from "../harnesses/capabilities.js";
import type { RoleConfig } from "./roles.js";
import { applyHarnessCapabilities, isClaudeModel, resolveBuilderRole } from "./builder-role.js";
import { parseRoleArgs } from "./role-args.js";

const tempDirs: string[] = [];

async function tempHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await mkdtemp(join(tmpdir(), "loopsync-builder-role-"));
  tempDirs.push(home);
  return { home, env: { LOOPSYNC_HOME: home } };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function workerRole(overrides: Partial<RoleConfig> = {}): RoleConfig {
  return {
    harness: "pi",
    model: "deepseek-v4.1-flash",
    auth: "oauth_cli",
    envStrip: [],
    sandbox: "none",
    toolProfile: "builder_scoped",
    ...overrides,
  };
}

describe("resolveBuilderRole", () => {
  it("uses the built-in builder default with no overrides", async () => {
    const { env } = await tempHome();
    const { role, source } = await resolveBuilderRole({ env });
    expect(role).toMatchObject({
      harness: "claude",
      model: "deepseek-v4.1-flash",
      toolProfile: "builder_scoped",
      fallback: [{ harness: "pi", model: "deepseek-v4.1-flash", provider: "opencode-go" }],
    });
    expect(role.provider).toBeUndefined();
    expect(source).toBe("default");
  });

  it("lets --role win over repo roles, the active profile, and the global config", async () => {
    const { home, env } = await tempHome();
    await writeJson(join(home, "config.json"), { roles: { builder: { model: "from-config" } } });
    await writeJson(join(home, "profiles.json"), {
      active: "fast-go",
      profiles: { "fast-go": { roles: { builder: { model: "from-profile" } } } },
    });
    const repoRoles = { builder: { harness: "pi" as const, model: "from-repo" } };

    expect((await resolveBuilderRole({ env, repoRoles })).role.model).toBe("from-repo");

    const cli = parseRoleArgs(["builder=opencode:from-cli"]);
    const { role, source } = await resolveBuilderRole({ env, repoRoles, cli });
    expect(role).toMatchObject({ harness: "opencode", model: "from-cli" });
    expect(source).toBe("cli");
  });

  it("maps harness.model to the repo layer when roles.builder.model is absent", async () => {
    const { env } = await tempHome();
    const { role, source } = await resolveBuilderRole({
      env,
      repoRoles: { builder: { harness: "opencode" } },
      harnessModel: "glm-5.3",
    });
    expect(role).toMatchObject({ harness: "opencode", model: "glm-5.3" });
    expect(role.provider).toBeUndefined();
    expect(source).toBe("repo");
  });

  it("lets repo roles.builder.model and --role win over harness.model", async () => {
    const { env } = await tempHome();
    const repoWins = await resolveBuilderRole({
      env,
      repoRoles: { builder: { model: "from-repo" } },
      harnessModel: "from-harness",
    });
    expect(repoWins.role.model).toBe("from-repo");

    const cliWins = await resolveBuilderRole({
      env,
      harnessModel: "from-harness",
      cli: parseRoleArgs(["builder=pi:from-cli"]),
    });
    expect(cliWins.role.model).toBe("from-cli");
    expect(cliWins.source).toBe("cli");
  });

  it("uses the wave harness input as a builder harness override", async () => {
    const { env } = await tempHome();
    const input = await resolveBuilderRole({ env, harnessInput: "opencode" });
    expect(input.role).toMatchObject({
      harness: "opencode",
      model: "deepseek-v4.1-flash",
    });
    expect(input.role.provider).toBeUndefined();

    const overRepo = await resolveBuilderRole({
      env,
      repoRoles: { builder: { harness: "pi" } },
      harnessInput: "opencode",
    });
    expect(overRepo.role.harness).toBe("opencode");
  });

  it("lets --role builder beat the wave harness input", async () => {
    const { env } = await tempHome();
    const { role, source } = await resolveBuilderRole({
      env,
      harnessInput: "pi",
      cli: parseRoleArgs(["builder=claude:deepseek-v4.1-flash"]),
    });
    expect(role).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
    expect(source).toBe("cli");
  });

  it("replaces the lower-layer builder fallback list", async () => {
    const { env } = await tempHome();
    const { role } = await resolveBuilderRole({
      env,
      repoRoles: { builder: { fallback: [{ harness: "opencode", model: "from-repo" }] } },
      cli: parseRoleArgs(["builder=pi:glm-5.3,fallback=codex:gpt-6.2-sol"]),
    });
    expect(role.fallback).toEqual([{ harness: "codex", model: "gpt-6.2-sol" }]);
  });

  it("rejects a Claude builder model from the repo layer", async () => {
    const { env } = await tempHome();
    await expect(
      resolveBuilderRole({ env, repoRoles: { builder: { harness: "pi", model: "claude-opus-5-5" } } })
    ).rejects.toThrow(/builder role must not use a Claude model[\s\S]*"claude-opus-5-5"[\s\S]*repo layer/);
  });

  it("rejects a Claude builder model from the CLI layer", async () => {
    const { env } = await tempHome();
    await expect(
      resolveBuilderRole({ env, cli: parseRoleArgs(["builder=claude:claude-sonnet-4"]) })
    ).rejects.toThrow(/builder role must not use a Claude model[\s\S]*"claude-sonnet-4"[\s\S]*cli layer/);
  });

  it("rejects a Claude builder fallback model", async () => {
    const { env } = await tempHome();
    await expect(
      resolveBuilderRole({
        env,
        repoRoles: { builder: { fallback: [{ harness: "claude", model: "claude-haiku-4" }] } },
      })
    ).rejects.toThrow(/fallback model[\s\S]*"claude-haiku-4"[\s\S]*repo layer/);
  });

  it("allows a Claude harness with a non-Claude model", async () => {
    const { env } = await tempHome();
    const { role } = await resolveBuilderRole({
      env,
      cli: parseRoleArgs(["builder=claude:deepseek-v4.1-flash"]),
    });
    expect(role).toMatchObject({ harness: "claude", model: "deepseek-v4.1-flash" });
  });

  it("allows Claude models for other roles", async () => {
    const { env } = await tempHome();
    const { role } = await resolveBuilderRole({
      env,
      cli: parseRoleArgs([
        "orchestrator=claude:claude-opus-5-5",
        "reviewer=claude:claude-haiku-4",
      ]),
    });
    expect(role.model).toBe("deepseek-v4.1-flash");
  });
});

describe("isClaudeModel", () => {
  it("detects Claude ids and family names", () => {
    expect(isClaudeModel("claude-opus-5-5")).toBe(true);
    expect(isClaudeModel("Claude-Sonnet-4")).toBe(true);
    expect(isClaudeModel("anthropic/sonnet-4")).toBe(true);
    expect(isClaudeModel("gpt-6.2-sol-fable")).toBe(true);
    expect(isClaudeModel("claude-haiku-4")).toBe(true);
  });

  it("leaves other model ids alone", () => {
    expect(isClaudeModel("deepseek-v4.1-flash")).toBe(false);
    expect(isClaudeModel("gpt-6.2-sol")).toBe(false);
    expect(isClaudeModel("glm-5.3")).toBe(false);
    expect(isClaudeModel("my-claude-alias")).toBe(false);
  });
});

describe("applyHarnessCapabilities", () => {
  it("drops reasoningEffort the harness does not support and warns once", () => {
    // "ultra" is not in pi's allowed list either way, so this stays a dropped value.
    const role = workerRole({ reasoningEffort: "ultra" });
    const result = applyHarnessCapabilities(role, PI_CAPABILITIES);
    expect(result.role.reasoningEffort).toBeUndefined();
    expect(result.role.model).toBe("deepseek-v4.1-flash");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/reasoningEffort/);
    expect(result.warnings[0]).toMatch(/pi/);
    // The input role is not changed.
    expect(role.reasoningEffort).toBe("ultra");
  });

  it("keeps a supported reasoningEffort without a warning", () => {
    const role = workerRole({ harness: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" });
    const result = applyHarnessCapabilities(role, CODEX_CAPABILITIES);
    expect(result.role.reasoningEffort).toBe("high");
    expect(result.warnings).toEqual([]);
  });

  it("drops a reasoningEffort value the harness rejects", () => {
    const role = workerRole({ harness: "codex", model: "gpt-6.2-sol", reasoningEffort: "none" });
    const result = applyHarnessCapabilities(role, CODEX_CAPABILITIES);
    expect(result.role.reasoningEffort).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
  });

  it("drops reasoningEffort for Claude", () => {
    // "ultra" stays outside Claude's allowed list, so it is dropped either way.
    const role = workerRole({ harness: "claude", model: "deepseek-v4.1-flash", reasoningEffort: "ultra" });
    const result = applyHarnessCapabilities(role, CLAUDE_CAPABILITIES);
    expect(result.role.reasoningEffort).toBeUndefined();
    expect(result.warnings).toHaveLength(1);
  });

  it("does nothing when reasoningEffort is absent", () => {
    const result = applyHarnessCapabilities(workerRole(), PI_CAPABILITIES);
    expect(result.warnings).toEqual([]);
    expect(result.role).toEqual(workerRole());
  });
});
