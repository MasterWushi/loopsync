// Gate step: candidate reset/rollback guards and the verify failure log.
import { join } from "node:path";
import { currentHeadSha, gitOutput } from "../../git/drift.js";
import { assertInsideWorktree } from "../../git/worktree.js";
import { redactSecretsCounted } from "../../guards/circuit-breaker.js";
import {
  logsDir,
  writeFileAtomic,
  type VerificationReceipt,
} from "../../state/store.js";
import { emitRedaction, type TelemetryContext } from "../../telemetry/index.js";
import { failureEnvelopesFromReceipt } from "../envelopes.js";

/** `git reset --hard` is only ever called after the candidate worktree is asserted. */
export async function resetCandidate(candidatePath: string, sha: string): Promise<void> {
  await assertInsideWorktree(candidatePath, candidatePath);
  try {
    await gitOutput(candidatePath, ["cherry-pick", "--abort"]);
  } catch {
    // Nothing in progress.
  }
  await gitOutput(candidatePath, ["reset", "--hard", sha]);
}

/**
 * Why an in-place candidate must not be reset, or null when it is safe. The reset is safe only
 * while the candidate is on its branch, HEAD is the tip loopsync made, and preWaveSha is an
 * ancestor, so `reset --hard preWaveSha` drops only this wave's commits.
 */
export async function inPlaceRollbackProblem(
  candidatePath: string,
  branch: string,
  preWaveSha: string,
  loopsyncTip: string
): Promise<string | null> {
  const current = (await gitOutput(candidatePath, ["branch", "--show-current"])).trim();
  if (current !== branch) {
    return `the checkout is on ${current || "a detached HEAD"}, not ${branch}`;
  }
  const head = await currentHeadSha(candidatePath);
  if (head !== loopsyncTip) {
    return `HEAD moved to ${head}, not the loopsync commit ${loopsyncTip}`;
  }
  try {
    await gitOutput(candidatePath, ["merge-base", "--is-ancestor", preWaveSha, head]);
  } catch {
    return `${preWaveSha} is not an ancestor of HEAD`;
  }
  return null;
}

export async function writeVerifyFailureLog(
  repoRoot: string,
  runId: string,
  wave: number,
  receipt: VerificationReceipt,
  telemetry: TelemetryContext
): Promise<string> {
  const lines: string[] = [];
  for (const check of receipt.tier1) {
    if (!check.passed) {
      lines.push(`## ${check.id} (exit ${check.exitCode})\n${check.excerpt}`);
    }
  }
  if (receipt.guard && !receipt.guard.ok) {
    lines.push(`## Diff guard\n${receipt.guard.violations.join("\n")}`);
  }
  if (receipt.drift.status === "conflicted") {
    lines.push(`## Drift\n${receipt.drift.conflictedFiles.join("\n")}`);
  }
  const target = join(logsDir(repoRoot, runId), `wave-${wave}-verify.log`);
  const redacted = redactSecretsCounted(lines.join("\n\n"));
  await writeFileAtomic(target, `${redacted.text}\n`);
  await emitRedaction(telemetry, "wave.verify_log", redacted.count);

  // Compact, typed failure envelopes for the next retry prompt (the .log stays for humans).
  const envelopes = failureEnvelopesFromReceipt(receipt);
  const jsonTarget = join(logsDir(repoRoot, runId), `wave-${wave}-verify.json`);
  const redactedJson = redactSecretsCounted(`${JSON.stringify(envelopes, null, 2)}\n`);
  await writeFileAtomic(jsonTarget, redactedJson.text);
  await emitRedaction(telemetry, "wave.verify_json", redactedJson.count);
  return target;
}
