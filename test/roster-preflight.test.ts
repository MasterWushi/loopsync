import { describe, expect, it } from "vitest";
import type { DoctorCheck } from "../src/actions/doctor.js";
import {
  defaultRoles,
  roleNames,
  type ModelCatalog,
  type ResolvedRoles,
  type RoleConfig,
  type RoleName,
} from "../src/config/roles.js";
import { runPreflight, type PreflightDeps } from "../src/roster/preflight.js";

function makeRoles(
  overrides: Partial<Record<RoleName, Partial<RoleConfig>>> = {}
): ResolvedRoles {
  const roles = defaultRoles();
  for (const role of roleNames) {
    const override = overrides[role];
    if (override !== undefined) roles[role] = { ...roles[role], ...override };
  }
  return roles;
}

function catalogFor(roles: ResolvedRoles): ModelCatalog {
  return {
    models: Object.fromEntries(roleNames.map((role) => [roles[role].model, {}])),
  };
}

function depsWith(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  return {
    findBinary: async (cmd) => `/usr/local/bin/${cmd}`,
    oauth: async () => ({ verdict: "pass", detail: "OAuth ok." }),
    ...overrides,
  };
}

function byId(checks: DoctorCheck[]): Map<string, DoctorCheck> {
  return new Map(checks.map((check) => [check.id, check]));
}

describe("runPreflight", () => {
  it("passes every check when binaries, OAuth, models, and the reviewer profile are good", async () => {
    const roles = makeRoles({ explore: { harness: "pi" }, deslop: { harness: "pi" } });
    const checks = await runPreflight(roles, catalogFor(roles), depsWith());
    const map = byId(checks);

    expect(checks.some((check) => check.verdict === "fail" || check.verdict === "error")).toBe(false);
    for (const role of roleNames) {
      expect(map.get(`role-${role}-binary`)?.verdict).toBe("pass");
      expect(map.get(`role-${role}-model`)?.verdict).toBe("pass");
    }
    expect(map.get("role-orchestrator-oauth")?.verdict).toBe("pass");
    expect(map.get("role-reviewer-oauth")?.verdict).toBe("pass");
    expect(map.get("role-explore-oauth")?.verdict).toBe("skipped");
    expect(map.get("role-explore-oauth")?.detail).toBe("no OAuth probe for pi");
    expect(map.get("reviewer-session")?.verdict).toBe("pass");
  });

  it("fails the binary check when the harness is not on PATH", async () => {
    const roles = makeRoles({ reviewer: { harness: "codex" } });
    const deps = depsWith({
      findBinary: async (cmd) => (cmd === "codex" ? undefined : `/usr/local/bin/${cmd}`),
    });
    const checks = await runPreflight(roles, catalogFor(roles), deps);
    const map = byId(checks);

    expect(map.get("role-reviewer-binary")).toEqual({
      id: "role-reviewer-binary",
      verdict: "fail",
      detail: "Binary not found: codex",
    });
  });

  it("checks every distinct harness in a role, including fallbacks", async () => {
    const roles = makeRoles({
      builder: {
        harness: "pi",
        fallback: [
          { harness: "opencode", model: "deepseek-v4.1-flash" },
          { harness: "codex", model: "gpt-6.2-sol" },
        ],
      },
    });
    const calls: string[] = [];
    const deps = depsWith({
      findBinary: async (cmd) => {
        calls.push(cmd);
        return `/usr/local/bin/${cmd}`;
      },
    });
    const checks = await runPreflight(roles, catalogFor(roles), deps);
    const map = byId(checks);

    expect(map.get("role-builder-binary")?.verdict).toBe("pass");
    expect(map.get("role-builder-fallback-1-binary")?.verdict).toBe("pass");
    expect(map.get("role-builder-fallback-2-binary")?.verdict).toBe("pass");
    expect(calls).toContain("opencode");
    expect(calls).toContain("codex");
  });

  it("probes each OAuth harness at most once across all roles", async () => {
    const roles = makeRoles({
      orchestrator: { harness: "claude" },
      builder: { harness: "codex" },
      reviewer: { harness: "claude" },
      explore: { harness: "pi" },
      deslop: { harness: "opencode" },
    });
    const calls: string[] = [];
    const deps = depsWith({
      oauth: async (harness) => {
        calls.push(harness);
        return { verdict: "pass", detail: `OAuth ok for ${harness}.` };
      },
    });
    const checks = await runPreflight(roles, catalogFor(roles), deps);
    const map = byId(checks);

    expect(calls).toEqual(["claude", "codex"]);
    expect(map.get("role-orchestrator-oauth")?.detail).toBe("OAuth ok for claude.");
    expect(map.get("role-builder-oauth")?.detail).toBe("OAuth ok for codex.");
    expect(map.get("role-reviewer-oauth")?.detail).toBe("OAuth ok for claude.");
    expect(map.get("role-deslop-oauth")).toEqual({
      id: "role-deslop-oauth",
      verdict: "skipped",
      detail: "no OAuth probe for opencode",
    });
  });

  it("skips model checks when there is no catalog", async () => {
    const roles = makeRoles();
    const checks = await runPreflight(roles, null, depsWith());
    const map = byId(checks);

    for (const role of roleNames) {
      expect(map.get(`role-${role}-model`)?.verdict).toBe("skipped");
    }
    expect(checks.every((check) => check.verdict !== "fail")).toBe(true);
  });

  it("fails the model check when the model is absent from the catalog", async () => {
    const roles = makeRoles({ builder: { model: "not-in-catalog" } });
    const checks = await runPreflight(roles, catalogFor(makeRoles()), depsWith());
    const modelCheck = byId(checks).get("role-builder-model");

    expect(modelCheck?.verdict).toBe("fail");
    expect(modelCheck?.detail).toContain("not-in-catalog");
    expect(modelCheck?.detail).toContain("models.json");
    expect(byId(checks).get("role-orchestrator-model")?.verdict).toBe("pass");
  });

  it("fails the reviewer session rule when the reviewer is not read-only", async () => {
    const roles = makeRoles({ reviewer: { toolProfile: "builder_scoped" } });
    const checks = await runPreflight(roles, catalogFor(roles), depsWith());
    const session = byId(checks).get("reviewer-session");

    expect(session?.verdict).toBe("fail");
    expect(session?.detail).toContain("reviewer_readonly");
  });
});
