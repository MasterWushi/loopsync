import { execFile, spawn } from "node:child_process";
import type { Stats } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { VERSION } from "../version.js";
import { UpdateError } from "./errors.js";
import {
  compareTagVersions,
  findOnPath,
  releasesDirectory,
  sourceGitPath,
  versionFromTag,
  type UpdateState,
} from "./state.js";

const execFileAsync = promisify(execFile);
const SMOKE_TIMEOUT_MS = 30_000;

export interface BuildReleaseInput {
  sourceGit: string;
  tag: string;
  /** Temporary directory the release is built in. */
  targetDir: string;
  logPath: string;
}

export type BuildRelease = (input: BuildReleaseInput) => Promise<void>;

export interface SmokeTestInput {
  tag: string;
  /** Tag without its `v`, as `loopsync --version` must print it. */
  version: string;
  releaseDir: string;
  env: NodeJS.ProcessEnv;
}

export type SmokeTest = (input: SmokeTestInput) => Promise<void>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function releaseDirectory(home: string, tag: string): string {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) {
    throw new UpdateError(`Invalid release tag ${JSON.stringify(tag)}.`);
  }
  return join(releasesDirectory(home), tag);
}

export async function appendUpdateLog(logPath: string, text: string): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true });
  const body = text.endsWith("\n") ? text : `${text}\n`;
  await appendFile(logPath, redactSecrets(body), "utf8");
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function captureCommand(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

interface RunLoggedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Redacted command line for the log; defaults to command plus args. */
  label?: string;
  allowFailure?: boolean;
}

async function runLogged(
  command: string,
  args: readonly string[],
  logPath: string,
  options: RunLoggedOptions = {}
): Promise<CommandResult> {
  let result: CommandResult;
  try {
    result = await captureCommand(command, args, options);
  } catch (error) {
    await appendUpdateLog(
      logPath,
      `\n$ ${options.label ?? `${command} ${args.join(" ")}`}\nfailed to start: ${errorMessage(error)}`
    );
    throw new UpdateError(`Could not run ${command}: ${errorMessage(error)}`);
  }
  await appendUpdateLog(
    logPath,
    `\n$ ${options.label ?? `${command} ${args.join(" ")}`}\n${result.stdout}${result.stderr}`
  );
  if (result.code !== 0 && !options.allowFailure) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-5).join("\n");
    throw new UpdateError(
      `${command} ${args[0] ?? ""} exited with code ${result.code}` +
        (detail ? `: ${detail}` : ".") +
        ` See ${logPath}.`
    );
  }
  return result;
}

/** Clone the bare source cache when missing and make `origin` fetch tags too. */
export async function ensureSourceGit(
  home: string,
  source: string,
  logPath: string
): Promise<string> {
  await mkdir(home, { recursive: true });
  const sourceGit = sourceGitPath(home);
  if (!(await lstatOrNull(sourceGit))) {
    await runLogged("git", ["clone", "--bare", source, sourceGit], logPath, {
      label: "git clone --bare <source> source.git",
    });
  }

  const remotes = await captureCommand("git", ["--git-dir", sourceGit, "remote"]);
  if (remotes.code !== 0) {
    throw new UpdateError(
      `Could not read remotes from ${sourceGit}: ${(remotes.stderr || remotes.stdout).trim()}`
    );
  }
  const hasOrigin = remotes.stdout
    .split("\n")
    .map((line) => line.trim())
    .includes("origin");
  if (hasOrigin) {
    await runLogged("git", ["--git-dir", sourceGit, "remote", "set-url", "origin", source], logPath, {
      label: "git remote set-url origin <source>",
    });
  } else {
    await runLogged("git", ["--git-dir", sourceGit, "remote", "add", "origin", source], logPath, {
      label: "git remote add origin <source>",
    });
  }

  await runLogged("git", ["--git-dir", sourceGit, "config", "--unset-all", "remote.origin.fetch"], logPath, {
    allowFailure: true,
  });
  await runLogged(
    "git",
    ["--git-dir", sourceGit, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"],
    logPath
  );
  await runLogged(
    "git",
    ["--git-dir", sourceGit, "config", "--add", "remote.origin.fetch", "refs/tags/*:refs/tags/*"],
    logPath
  );
  await runLogged("git", ["--git-dir", sourceGit, "fetch", "--prune", "--tags", "origin"], logPath);
  return sourceGit;
}

/** Strict `vX.Y.Z` tags, highest first. */
export async function listVersionTags(home: string): Promise<string[]> {
  const result = await captureCommand("git", [
    "--git-dir",
    sourceGitPath(home),
    "tag",
    "--list",
  ]);
  if (result.code !== 0) {
    throw new UpdateError(
      `Could not list tags from ${sourceGitPath(home)}: ${(result.stderr || result.stdout).trim()}`
    );
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((tag) => /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag))
    .sort((left, right) => compareTagVersions(right, left));
}

/** Extract one tag's tree into `targetDir` with `git archive | tar -x`, no shell. */
export async function extractTag(
  sourceGit: string,
  tag: string,
  targetDir: string,
  logPath: string
): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const stderrChunks: string[] = [];
  const result = await new Promise<{ code: number }>((resolve) => {
    let archiveCode: number | null = null;
    let tarCode: number | null = null;
    let failure: string | null = null;
    let settled = false;

    const archive = spawn("git", ["--git-dir", sourceGit, "archive", tag], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tar = spawn("tar", ["-x", "-C", targetDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Pipe in JS (not by handing the stream to stdio) so the archive's stdout keeps
    // flowing and both close events fire.
    archive.stdout?.pipe(tar.stdin);
    tar.stdin?.on("error", () => {
      // A failed tar can close its stdin while git is still writing.
    });

    const finish = (): void => {
      if (settled || archiveCode === null || tarCode === null) {
        return;
      }
      settled = true;
      const code = failure ? 1 : archiveCode !== 0 ? archiveCode : tarCode;
      if (failure) {
        stderrChunks.push(`${failure}\n`);
      }
      resolve({ code });
    };

    archive.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString()));
    tar.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString()));
    archive.on("error", (error) => {
      failure = `git archive failed: ${errorMessage(error)}`;
      archiveCode = 1;
      finish();
    });
    tar.on("error", (error) => {
      failure = `tar failed: ${errorMessage(error)}`;
      tarCode = 1;
      finish();
    });
    archive.on("close", (code) => {
      archiveCode = code ?? 1;
      finish();
    });
    tar.on("close", (code) => {
      tarCode = code ?? 1;
      finish();
    });
  });

  await appendUpdateLog(
    logPath,
    `\n$ git archive ${tag} | tar -x -C ${targetDir}\n${stderrChunks.join("")}`
  );
  if (result.code !== 0) {
    throw new UpdateError(
      `Could not extract ${tag} from ${sourceGit}: ${stderrChunks.join("").trim() || "archive failed"}.`
    );
  }
}

export async function defaultBuildRelease(input: BuildReleaseInput): Promise<void> {
  await rm(input.targetDir, { recursive: true, force: true });
  await mkdir(input.targetDir, { recursive: true });
  await extractTag(input.sourceGit, input.tag, input.targetDir, input.logPath);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  await runLogged(npm, ["ci", "--ignore-scripts"], input.logPath, { cwd: input.targetDir });
  await runLogged(npm, ["run", "build"], input.logPath, { cwd: input.targetDir });
}

function envRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      record[key] = value;
    }
  }
  return record;
}

function remainingMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new UpdateError("The release smoke test timed out after 30 seconds.");
  }
  return remaining;
}

async function mcpSmokeTest(
  mcpPath: string,
  cwd: string,
  env: Record<string, string>,
  deadline: number
): Promise<void> {
  const client = new Client(
    { name: "loopsync-update-smoke", version: VERSION },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath],
    cwd,
    env,
    stderr: "pipe",
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new UpdateError("The release MCP smoke test timed out after 30 seconds."));
      }, remainingMs(deadline));
    });
    const tools = await Promise.race([
      (async () => {
        await client.connect(transport);
        return client.listTools(undefined, { timeout: remainingMs(deadline) });
      })(),
      timeout,
    ]);
    const names = new Set(tools.tools.map((tool) => tool.name));
    for (const required of ["start", "land", "update", "rollback"]) {
      if (!names.has(required)) {
        throw new UpdateError(`The release MCP server is missing the ${required} tool.`);
      }
    }
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    await client.close().catch(() => {
      // A failed connect may already have torn the transport down.
    });
  }
}

/**
 * `node dist/bin/loopsync.js --version` must print the tag version, and the MCP
 * server must start and expose the expected tools. Bounded by one 30 s deadline.
 */
export async function defaultSmokeTest(input: SmokeTestInput): Promise<void> {
  const deadline = Date.now() + SMOKE_TIMEOUT_MS;
  const env = {
    ...envRecord(process.env),
    ...envRecord(input.env),
    // A worker session never starts its own update.
    LOOPSYNC_WORKER: "1",
  };
  const cli = join(input.releaseDir, "dist", "bin", "loopsync.js");
  let stdout: string;
  try {
    const result = await execFileAsync(process.execPath, [cli, "--version"], {
      cwd: input.releaseDir,
      env,
      timeout: remainingMs(deadline),
      maxBuffer: 4 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (error) {
    throw new UpdateError(
      `The release CLI failed its smoke test (${cli} --version): ${errorMessage(error)}`
    );
  }
  const printed = stdout.trim();
  if (printed !== input.version) {
    throw new UpdateError(
      `The release CLI prints version ${JSON.stringify(printed)}, expected ${JSON.stringify(input.version)}.`
    );
  }

  const mcp = join(input.releaseDir, "dist", "bin", "loopsync-mcp.js");
  try {
    await mcpSmokeTest(mcp, input.releaseDir, env, deadline);
  } catch (error) {
    throw new UpdateError(
      `The release MCP server failed its smoke test (${mcp}): ${errorMessage(error)}`
    );
  }
}

async function chmodBinaries(releaseDir: string, warnings: string[]): Promise<void> {
  for (const name of ["loopsync.js", "loopsync-mcp.js"]) {
    const path = join(releaseDir, "dist", "bin", name);
    try {
      await chmod(path, 0o755);
    } catch (error) {
      warnings.push(`Could not make ${path} executable: ${errorMessage(error)}`);
    }
  }
}

/** Point `current` at `releases/<tag>` with a create-then-rename symlink swap. */
export async function switchCurrent(home: string, tag: string, pid = process.pid): Promise<void> {
  const link = join(home, `current.tmp-${pid}`);
  try {
    await rm(link, { recursive: true, force: true });
    await symlink(join("releases", tag), link, "dir");
    await rename(link, join(home, "current"));
  } catch (error) {
    await rm(link, { recursive: true, force: true });
    throw new UpdateError(
      `Could not switch ${join(home, "current")} to ${tag}: ${errorMessage(error)}.`
    );
  }
}

async function ensureShim(
  binDir: string,
  name: string,
  target: string,
  warnings: string[]
): Promise<void> {
  const shim = join(binDir, name);
  try {
    const stats = await lstatOrNull(shim);
    if (stats && !stats.isSymbolicLink()) {
      warnings.push(
        `${shim} is a regular file, not a loopsync symlink; left it unchanged. Remove it and run \`loopsync update\` to install the shim.`
      );
      return;
    }
    await mkdir(binDir, { recursive: true });
    if (stats) {
      await unlink(shim);
    }
    await symlink(target, shim);
  } catch (error) {
    warnings.push(`Could not create the ${shim} shim: ${errorMessage(error)}`);
  }
}

async function warnAboutPath(
  binDir: string,
  env: NodeJS.ProcessEnv,
  warnings: string[]
): Promise<void> {
  const shim = join(binDir, "loopsync");
  const found = await findOnPath("loopsync", env.PATH ?? "");
  if (!found) {
    warnings.push(`loopsync is not on PATH; add ${binDir} to PATH to run the installed version.`);
    return;
  }
  const [foundReal, shimReal] = await Promise.all([
    realpath(found).catch(() => found),
    realpath(shim).catch(() => shim),
  ]);
  if (foundReal !== shimReal) {
    warnings.push(
      `loopsync on PATH resolves to ${found}, not the shim at ${shim}; add ${binDir} to PATH.`
    );
  }
}

async function retainReleases(
  home: string,
  state: UpdateState,
  warnings: string[]
): Promise<void> {
  const keep = new Set<string>();
  if (state.current) {
    keep.add(state.current);
  }
  for (const tag of state.previous.slice(0, 2)) {
    keep.add(tag);
  }
  state.previous = state.previous.slice(0, 2);
  const releases = releasesDirectory(home);
  let entries;
  try {
    entries = await readdir(releases, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    warnings.push(`Could not prune old releases: ${errorMessage(error)}`);
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".tmp-")) {
      try {
        await rm(join(releases, entry.name), { recursive: true, force: true });
      } catch (error) {
        warnings.push(`Could not remove old temporary release ${entry.name}: ${errorMessage(error)}`);
      }
      continue;
    }
    if (!entry.isDirectory() || keep.has(entry.name)) {
      continue;
    }
    try {
      await rm(join(releases, entry.name), { recursive: true, force: true });
    } catch (error) {
      warnings.push(`Could not remove old release ${entry.name}: ${errorMessage(error)}`);
    }
  }
}

export interface InstallReleaseOptions {
  home: string;
  binDir: string;
  tag: string;
  /** Currently active tag, used for `from` and `previous`. */
  from: string;
  state: UpdateState;
  env: NodeJS.ProcessEnv;
  buildRelease: BuildRelease;
  smokeTest: SmokeTest;
  pid?: number;
  warnings: string[];
}

/**
 * Reuse or build `releases/<tag>`, smoke-test it, switch `current`, update the
 * state, install shims, and prune old releases. A failure leaves `current` alone.
 */
export async function installRelease(options: InstallReleaseOptions): Promise<void> {
  const { home, binDir, tag, from, state, env, buildRelease, smokeTest } = options;
  const pid = options.pid ?? process.pid;
  const warnings = options.warnings;
  const release = releaseDirectory(home, tag);
  const logPath = join(home, "update.log");

  let releaseExists = Boolean(await lstatOrNull(release));
  if (releaseExists) {
    try {
      await smokeTest({
        tag,
        version: versionFromTag(tag),
        releaseDir: release,
        env,
      });
    } catch (error) {
      releaseExists = false;
      await appendUpdateLog(
        logPath,
        `\nExisting release ${tag} failed its smoke test; rebuilding it: ${errorMessage(error)}`
      );
    }
  }

  if (!releaseExists) {
    const tmp = join(releasesDirectory(home), `.tmp-${tag}-${pid}`);
    try {
      await rm(tmp, { recursive: true, force: true });
      await buildRelease({ sourceGit: sourceGitPath(home), tag, targetDir: tmp, logPath });
      await smokeTest({ tag, version: versionFromTag(tag), releaseDir: tmp, env });
      // Only now remove an invalid older copy; current is never touched before this.
      await rm(release, { recursive: true, force: true });
      await rename(tmp, release);
    } catch (error) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw new UpdateError(
        `Update to ${tag} failed: ${errorMessage(error)}. Current version ${from} is unchanged.`
      );
    }
  }

  await chmodBinaries(release, warnings);
  try {
    await switchCurrent(home, tag, pid);
  } catch (error) {
    throw new UpdateError(`${errorMessage(error)} Current version ${from} is unchanged.`);
  }

  state.previous = [from, ...state.previous.filter((entry) => entry !== from && entry !== tag)];
  state.previous = [...new Set(state.previous)].slice(0, 2);
  state.current = tag;
  state.available = undefined;

  const cliTarget = join(home, "current", "dist", "bin", "loopsync.js");
  await ensureShim(binDir, "loopsync", cliTarget, warnings);
  await ensureShim(binDir, "loopsync-mcp", join(home, "current", "dist", "bin", "loopsync-mcp.js"), warnings);
  await warnAboutPath(binDir, env, warnings);
  await retainReleases(home, state, warnings);
}
