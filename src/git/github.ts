import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { assertNonEmptyBranch } from "./worktree.js";

const execFileAsync = promisify(execFile);

/** Test hook: allows a fake `gh` binary without mutating PATH. */
function ghBinary(): string {
  return process.env.LOOPSYNC_GH_BIN || "gh";
}

export class GhError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "GhError";
    this.exitCode = exitCode;
  }
}

export class CrossRepoPrError extends GhError {
  constructor(prNumber: number) {
    super(
      `Refusing to check out PR #${prNumber}: isCrossRepository=true (fork PRs are untrusted).`,
      40
    );
    this.name = "CrossRepoPrError";
  }
}

interface ExecError {
  message?: string;
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  code?: number | string;
}

function execErrorMessage(command: string, error: unknown): string {
  const err = error as ExecError;
  const stderr = typeof err.stderr === "string" ? err.stderr : err.stderr?.toString() ?? "";
  const detail = redactSecrets(stderr.trim() || err.message || String(error));
  return `${command} failed${err.code !== undefined ? ` (exit ${String(err.code)})` : ""}: ${detail}`;
}

export async function runGh(cwd: string, args: string[]): Promise<string> {
  const command = `${ghBinary()} ${args.join(" ")}`;
  try {
    const { stdout } = await execFileAsync(ghBinary(), args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      env: process.env,
    });
    return stdout;
  } catch (error) {
    throw new GhError(execErrorMessage(command, error));
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw new GhError(execErrorMessage(`git ${args.join(" ")}`, error));
  }
}

export interface GhRepoInfo {
  owner: string;
  name: string;
  defaultBranch: string;
}

export async function checkAuthAndRepo(cwd: string): Promise<GhRepoInfo> {
  await runGh(cwd, ["auth", "status"]);
  const raw = await runGh(cwd, ["repo", "view", "--json", "owner,name,defaultBranchRef"]);
  let parsed: {
    owner?: { login?: string } | string;
    name?: string;
    defaultBranchRef?: { name?: string } | null;
  };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GhError("gh repo view returned invalid JSON");
  }
  const owner = typeof parsed.owner === "string" ? parsed.owner : parsed.owner?.login ?? "";
  if (!owner || !parsed.name) {
    throw new GhError("gh repo view did not return owner/name");
  }
  return {
    owner,
    name: parsed.name,
    defaultBranch: parsed.defaultBranchRef?.name || "main",
  };
}

/** Abort with exit code 40 before any fork PR can be fetched or checked out. */
export async function assertNotCrossRepoPr(cwd: string, prNum: number): Promise<void> {
  const output = await runGh(cwd, [
    "pr",
    "view",
    String(prNum),
    "--json",
    "isCrossRepository",
    "--jq",
    ".isCrossRepository",
  ]);
  const value = output.trim();
  if (value === "true") {
    throw new CrossRepoPrError(prNum);
  }
  if (value !== "false") {
    throw new GhError(`Unexpected gh pr view output for PR #${prNum}: ${JSON.stringify(value)}`);
  }
}

export interface IssueComment {
  author: string;
  body: string;
  createdAt?: string;
}

export interface IssueDetails {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  comments: IssueComment[];
  url: string;
}

export async function fetchIssue(cwd: string, issueNum: number): Promise<IssueDetails> {
  const raw = await runGh(cwd, [
    "issue",
    "view",
    String(issueNum),
    "--json",
    "number,title,body,state,labels,comments,url",
  ]);
  let parsed: {
    number?: number;
    title?: string;
    body?: string;
    state?: string;
    labels?: Array<{ name?: string } | string>;
    comments?: Array<{ body?: string; createdAt?: string; author?: { login?: string } }>;
    url?: string;
  };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GhError(`gh issue view #${issueNum} returned invalid JSON`);
  }
  if (typeof parsed.number !== "number" || typeof parsed.title !== "string") {
    throw new GhError(`gh issue view #${issueNum} did not return number/title`);
  }
  return {
    number: parsed.number,
    title: parsed.title,
    body: parsed.body ?? "",
    state: parsed.state ?? "OPEN",
    labels: (parsed.labels ?? []).map((label) =>
      typeof label === "string" ? label : label.name ?? ""
    ),
    comments: (parsed.comments ?? []).map((comment) => ({
      author: comment.author?.login ?? "unknown",
      body: comment.body ?? "",
      ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
    })),
    url: parsed.url ?? "",
  };
}

export interface PublishDraftPrOptions {
  runId: string;
  title: string;
  body?: string;
  issueNumber?: number;
  base?: string;
  receiptMarkdown?: string;
  /** Main repo root that holds `.loopsync/runs/`. Defaults to `cwd`. */
  stateRoot?: string;
}

export interface PublishDraftPrResult {
  branch: string;
  base: string;
  bodyPath: string;
  created: boolean;
  number: number | null;
  url: string | null;
}

async function openPrForBranch(
  cwd: string,
  branch: string
): Promise<{ number: number; url: string } | null> {
  const raw = await runGh(cwd, [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number,url",
  ]);
  let parsed: Array<{ number?: number; url?: string }>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GhError(`gh pr list returned invalid JSON for branch ${branch}`);
  }
  const first = parsed.find((item) => typeof item.number === "number");
  if (!first?.number) {
    return null;
  }
  return { number: first.number, url: first.url ?? "" };
}

/**
 * Push the current branch and create (or update) a Draft PR.
 * Body always goes through `.loopsync/runs/<id>/pr-body.md` and `--body-file`.
 */
export async function publishDraftPr(
  cwd: string,
  opts: PublishDraftPrOptions
): Promise<PublishDraftPrResult> {
  if (
    !opts.runId ||
    opts.runId === "." ||
    opts.runId === ".." ||
    !/^[A-Za-z0-9._-]+$/.test(opts.runId)
  ) {
    throw new GhError(`runId must match [A-Za-z0-9._-]+ (got ${JSON.stringify(opts.runId)})`);
  }
  const current = (await runGit(cwd, ["branch", "--show-current"])).trim();
  const branch = assertNonEmptyBranch(current, "current git branch");
  const base = opts.base || (await checkAuthAndRepo(cwd)).defaultBranch;

  await runGit(cwd, ["push", "-u", "origin", "HEAD"]);

  const sections: string[] = [];
  if (opts.body?.trim()) {
    sections.push(opts.body.trim());
  }
  if (opts.issueNumber) {
    sections.push(`Closes #${opts.issueNumber}`);
  }
  if (opts.receiptMarkdown?.trim()) {
    sections.push(`## Verification Receipt\n\n${opts.receiptMarkdown.trim()}`);
  }
  const body = redactSecrets(`${sections.join("\n\n")}\n`);

  const runDir = join(opts.stateRoot ?? cwd, ".loopsync", "runs", opts.runId);
  const bodyPath = join(runDir, "pr-body.md");
  await mkdir(runDir, { recursive: true });
  await writeFile(bodyPath, body, "utf8");

  const existing = await openPrForBranch(cwd, branch);
  if (existing) {
    await runGh(cwd, ["pr", "edit", String(existing.number), "--body-file", bodyPath]);
    return {
      branch,
      base,
      bodyPath,
      created: false,
      number: existing.number,
      url: existing.url || null,
    };
  }

  const createdOutput = await runGh(cwd, [
    "pr",
    "create",
    "--draft",
    "--head",
    branch,
    "--base",
    base,
    "--title",
    redactSecrets(opts.title),
    "--body-file",
    bodyPath,
  ]);
  const url = createdOutput
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("http"))
    .pop() ?? null;
  const opened = await openPrForBranch(cwd, branch);
  return {
    branch,
    base,
    bodyPath,
    created: true,
    number: opened?.number ?? null,
    url: opened?.url || url,
  };
}
