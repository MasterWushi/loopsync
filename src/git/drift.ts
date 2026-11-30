import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function currentHeadSha(cwd: string): Promise<string> {
  return (await gitOutput(cwd, ["rev-parse", "HEAD"])).trim();
}

export async function currentBranchName(cwd: string): Promise<string> {
  return (await gitOutput(cwd, ["branch", "--show-current"])).trim();
}

export async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await gitOutput(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** True when `ancestor` is reachable from `descendant`; false for unrelated or invalid refs. */
export async function isAncestorRef(
  cwd: string,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  try {
    await gitOutput(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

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
