import type { DoctorCheck, DoctorVerdict } from "../actions/doctor.js";
import {
  modelCatalogPath,
  roleNames,
  type ModelCatalog,
  type ResolvedRoles,
  type RoleHarness,
} from "../config/roles.js";

/** Result of an OAuth probe, shaped like a `DoctorCheck` without an id. */
export interface PreflightOauthResult {
  verdict: DoctorVerdict;
  detail: string;
}

/**
 * Everything `runPreflight` needs from the outside world. Tests inject fakes so the
 * preflight never spawns a real CLI.
 */
export interface PreflightDeps {
  findBinary: (cmd: string) => Promise<string | undefined>;
  oauth: (harness: "claude" | "codex") => Promise<PreflightOauthResult>;
}

const HARNESS_BINARIES: Record<RoleHarness, string> = {
  claude: "claude",
  codex: "codex",
  pi: "pi",
  opencode: "opencode",
};

function isOauthHarness(harness: RoleHarness): harness is "claude" | "codex" {
  return harness === "claude" || harness === "codex";
}

/**
 * Check every resolved role for a runnable harness, a usable OAuth source, and a model the
 * catalog knows. Also checks the reviewer session rule. Pure apart from `deps`.
 *
 * Check ids:
 * - `role-<role>-binary`, `role-<role>-fallback-<n>-binary`
 * - `role-<role>-oauth`
 * - `role-<role>-model`
 * - `reviewer-session`
 */
export async function runPreflight(
  roles: ResolvedRoles,
  catalog: ModelCatalog | null,
  deps: PreflightDeps
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const oauthCache = new Map<"claude" | "codex", Promise<PreflightOauthResult>>();
  const catalogPath = modelCatalogPath();

  const checkBinary = async (id: string, harness: RoleHarness): Promise<void> => {
    const cmd = HARNESS_BINARIES[harness];
    const path = await deps.findBinary(cmd);
    if (path === undefined) {
      checks.push({ id, verdict: "fail", detail: `Binary not found: ${cmd}` });
      return;
    }
    checks.push({ id, verdict: "pass", detail: `${cmd} found at ${path}` });
  };

  for (const role of roleNames) {
    const config = roles[role];

    // One binary check per distinct harness in the role (primary first, then fallbacks).
    const seenHarnesses = new Set<RoleHarness>();
    await checkBinary(`role-${role}-binary`, config.harness);
    seenHarnesses.add(config.harness);
    const fallbacks = config.fallback ?? [];
    for (let index = 0; index < fallbacks.length; index += 1) {
      const fallbackHarness = fallbacks[index].harness;
      if (seenHarnesses.has(fallbackHarness)) continue;
      seenHarnesses.add(fallbackHarness);
      await checkBinary(`role-${role}-fallback-${index + 1}-binary`, fallbackHarness);
    }

    // OAuth: reuse one probe per harness across the whole preflight.
    const harness = config.harness;
    if (isOauthHarness(harness)) {
      let probe = oauthCache.get(harness);
      if (probe === undefined) {
        probe = deps.oauth(harness);
        oauthCache.set(harness, probe);
      }
      const { verdict, detail } = await probe;
      checks.push({ id: `role-${role}-oauth`, verdict, detail });
    } else {
      checks.push({
        id: `role-${role}-oauth`,
        verdict: "skipped",
        detail: `no OAuth probe for ${harness}`,
      });
    }

    // Model catalog membership (skipped when the user has no models.json).
    if (catalog === null) {
      checks.push({
        id: `role-${role}-model`,
        verdict: "skipped",
        detail: `No model catalog at ${catalogPath}; model check skipped.`,
      });
    } else if (Object.prototype.hasOwnProperty.call(catalog.models, config.model)) {
      checks.push({
        id: `role-${role}-model`,
        verdict: "pass",
        detail: `${config.model} is listed in ${catalogPath}.`,
      });
    } else {
      checks.push({
        id: `role-${role}-model`,
        verdict: "fail",
        detail: `Model ${config.model} is not listed in ${catalogPath}.`,
      });
    }
  }

  // The reviewer always runs in a new session; it must be read-only.
  const toolProfile = roles.reviewer.toolProfile;
  if (toolProfile === "reviewer_readonly") {
    checks.push({
      id: "reviewer-session",
      verdict: "pass",
      detail: "reviewer runs in a new read-only session (toolProfile reviewer_readonly).",
    });
  } else {
    checks.push({
      id: "reviewer-session",
      verdict: "fail",
      detail: `reviewer toolProfile is ${toolProfile}; expected reviewer_readonly.`,
    });
  }

  return checks;
}
