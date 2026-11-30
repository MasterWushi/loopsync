import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function makeTempDir(prefix = "loopsync-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeTempDir(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}

export async function writeFixture(
  root: string,
  relativePath: string,
  content: string
): Promise<string> {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function gitCommit(cwd: string, message: string): Promise<void> {
  await git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", message]);
}

export async function initRepo(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
}
