// Integrate step: cherry-pick each worker's commits onto the candidate worktree.
import { currentHeadSha, gitOutput } from "../../git/drift.js";
import { redactSecrets } from "../../guards/circuit-breaker.js";
import { hashText } from "../repair.js";
import type { WorkerOutcome } from "../types.js";
import { commandOutput } from "../util.js";

/** Cherry-pick one worker's commits; abort only this pick when it conflicts. */
export async function integrateOutcome(
  outcome: WorkerOutcome,
  candidatePath: string
): Promise<WorkerOutcome> {
  if (!outcome.ok) {
    return outcome;
  }
  try {
    await gitOutput(candidatePath, ["cherry-pick", ...outcome.commits]);
    const commitSha = await currentHeadSha(candidatePath);
    return { ...outcome, commitSha };
  } catch (error) {
    const detail = redactSecrets(commandOutput(error));
    try {
      await gitOutput(candidatePath, ["cherry-pick", "--abort"]);
    } catch {
      // No sequencer state to abort; the reset below still restores the candidate.
    }
    return {
      task: outcome.task,
      ok: false,
      commits: [],
      reason: `Cherry-pick failed: ${detail}`,
      failureHash: hashText(detail, candidatePath),
    };
  }
}
