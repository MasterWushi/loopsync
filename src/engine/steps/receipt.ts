// Receipt step: save worker refs and remove worker worktrees and branches.
import { access } from "node:fs/promises";
import { gitOutput } from "../../git/drift.js";
import { removeWorktree } from "../../git/worktree.js";
import type { WorkerEntry } from "../types.js";
import { errorMessage } from "../util.js";
import { saveWorkerRef } from "./build.js";

export async function cleanupWorkers(
  repoRoot: string,
  entries: WorkerEntry[],
  warnings: string[],
  saved: { runId: string; baseSha: string }
): Promise<void> {
  for (const entry of entries) {
    if (entry.launched) {
      try {
        // Keep the worker's commits before its branch is deleted.
        await saveWorkerRef(repoRoot, saved.runId, entry, saved.baseSha);
      } catch (error) {
        warnings.push(
          `Could not save worker commits of ${entry.branch}: ${errorMessage(error)}; kept the branch.`
        );
        continue;
      }
    }
    try {
      await removeWorktree(repoRoot, entry.worktreePath, true);
    } catch {
      try {
        await access(entry.worktreePath);
        warnings.push(`Could not remove worker worktree ${entry.worktreePath}`);
      } catch {
        // The worktree was never created; nothing to remove.
      }
    }
    try {
      const existing = (await gitOutput(repoRoot, ["branch", "--list", entry.branch])).trim();
      if (existing) {
        await gitOutput(repoRoot, ["branch", "-D", entry.branch]);
      }
    } catch (error) {
      warnings.push(`Could not delete worker branch ${entry.branch}: ${errorMessage(error)}`);
    }
  }
  try {
    await gitOutput(repoRoot, ["worktree", "prune"]);
  } catch {
    // Prune is best-effort cleanup.
  }
}
