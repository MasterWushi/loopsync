import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DriftReport {
  status: "clean" | "conflicted";
  treeOid?: string;
  conflictedFiles: string[];
}

export async function checkDrift(cwd: string, targetRef = "origin/main"): Promise<DriftReport> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["merge-tree", "--write-tree", "--no-messages", "--name-only", targetRef, "HEAD"],
      { cwd }
    );
    const treeOid = stdout.trim().split("\n")[0];
    return { status: "clean", treeOid, conflictedFiles: [] };
  } catch (err: any) {
    if (err.code === 1 && typeof err.stdout === "string") {
      const lines = err.stdout.trim().split("\n").filter(Boolean);
      return {
        status: "conflicted",
        treeOid: lines[0],
        conflictedFiles: lines.slice(1),
      };
    }
    throw err;
  }
}
