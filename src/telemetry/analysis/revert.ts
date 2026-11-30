import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { telemetryStreamPath } from "../paths.js";
import { appendTelemetry } from "../writer.js";
import { readTelemetryJsonl, str } from "./reader.js";

const execFileAsync = promisify(execFile);

export interface RevertedOutcome {
  runId: string;
  landedSha: string;
  revertSha: string;
  ref: string;
}

export interface RevertCheckOptions {
  /** `telemetry.enabled`; with `false` nothing is appended. Default `true`. */
  enabled?: boolean;
}

async function git(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

async function refExists(repoRoot: string, ref: string): Promise<boolean> {
  return (await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) !== null;
}

/**
 * The default branch: `origin/HEAD` when set, else local `main`, else `master`, else `HEAD`.
 * Returns `null` outside a git repository.
 */
export async function resolveDefaultBranch(repoRoot: string): Promise<string | null> {
  const remoteHead = (
    await git(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
  )?.trim();
  if (remoteHead && (await refExists(repoRoot, remoteHead))) return remoteHead;
  for (const branch of ["main", "master"]) {
    if (await refExists(repoRoot, `refs/heads/${branch}`)) return branch;
  }
  return (await refExists(repoRoot, "HEAD")) ? "HEAD" : null;
}

/** Map each reverted SHA to the reverting commit, from `This reverts commit <sha>` messages. */
async function findReverts(repoRoot: string, refs: string[]): Promise<Map<string, string>> {
  const reverts = new Map<string, string>();
  if (refs.length === 0) return reverts;
  const out = await git(repoRoot, [
    "log",
    "--fixed-strings",
    "--grep=This reverts commit ",
    "--format=%H%x1f%B%x1e",
    ...refs,
    "--",
  ]);
  if (out === null) return reverts;
  for (const entry of out.split("\x1e")) {
    const [commit, body] = entry.split("\x1f");
    if (!commit || body === undefined) continue;
    // Only a whole 7-40 hex SHA; a longer hex or alphanumeric token is not a SHA.
    for (const match of body.matchAll(/This reverts commit ([0-9a-f]{7,40})(?![0-9A-Za-z])/g)) {
      if (!reverts.has(match[1]!)) reverts.set(match[1]!, commit.trim());
    }
  }
  return reverts;
}

export interface RevertCheckResult {
  /** Landed SHAs without a `reverted` outcome yet that have a revert commit. */
  found: RevertedOutcome[];
  /** The `reverted` outcomes this call appended; empty when telemetry is disabled. */
  written: RevertedOutcome[];
}

/** {@link checkRevertsDetailed}, returning only the `reverted` outcomes it wrote. */
export async function checkReverts(
  repoRoot: string,
  runIds: readonly string[],
  options: RevertCheckOptions = {}
): Promise<RevertedOutcome[]> {
  return (await checkRevertsDetailed(repoRoot, runIds, options)).written;
}

/**
 * For each landed SHA in the runs' `outcomes.jsonl`, look for a commit on the default branch
 * (and on the land's `baseBranch`) whose message contains `This reverts commit <sha>`. Append one
 * `reverted` outcome per landed SHA that has none yet, so repeated calls append nothing new.
 * Never throws.
 */
export async function checkRevertsDetailed(
  repoRoot: string,
  runIds: readonly string[],
  options: RevertCheckOptions = {}
): Promise<RevertCheckResult> {
  const result: RevertCheckResult = { found: [], written: [] };
  try {
    const pending: { runId: string; landedSha: string }[] = [];
    const refs = new Set<string>();
    for (const runId of runIds) {
      const { records } = await readTelemetryJsonl(telemetryStreamPath(repoRoot, runId, "outcomes"));
      const reverted = new Set<string>();
      for (const r of records) {
        const sha = str(r.landedSha);
        if (r.kind === "reverted" && sha) reverted.add(sha);
      }
      for (const r of records) {
        const sha = str(r.landedSha);
        if (r.kind !== "land" || !sha || reverted.has(sha)) continue;
        reverted.add(sha); // one check per SHA
        pending.push({ runId, landedSha: sha });
        const base = str(r.baseBranch);
        if (base && (await refExists(repoRoot, `refs/heads/${base}`))) refs.add(base);
      }
    }
    if (pending.length === 0) return result;
    const defaultBranch = await resolveDefaultBranch(repoRoot);
    if (defaultBranch) refs.add(defaultBranch);
    const reverts = await findReverts(repoRoot, [...refs]);
    const enabled = options.enabled ?? true;
    for (const { runId, landedSha } of pending) {
      const revertSha = reverts.get(landedSha);
      if (!revertSha) continue;
      const ref = defaultBranch ?? "HEAD";
      const outcome: RevertedOutcome = { runId, landedSha, revertSha, ref };
      result.found.push(outcome);
      if (!enabled) continue;
      await appendTelemetry({ repoRoot, runId, enabled }, "outcomes", "reverted", {
        landedSha,
        revertSha,
        ref,
      });
      result.written.push(outcome);
    }
    return result;
  } catch {
    return result;
  }
}
