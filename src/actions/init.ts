import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { defineAction, type ActionContext } from "./define-action.js";
import { probeAction, type ProbeResult } from "./probe.js";
import { runVerify, type VerifyResult } from "./verify.js";
import {
  detectProject,
  loopsyncConfigSchema,
  type DetectedProject,
  type Tier1Check,
} from "../adapters/detector.js";
import { detectDefaultBranch } from "../git/default-branch.js";
import { gitOutput } from "../git/drift.js";
import { installBundledSkills } from "../harnesses/skills.js";
import { writeFileAtomic } from "../state/store.js";

export const initInputSchema = z
  .object({
    force: z.boolean().default(false),
    dryRun: z.boolean().default(false),
    /** Stage and commit only the files this run created or overwrote. */
    commit: z.boolean().default(false),
    /** Run `probe` and `verify` after init (and after the commit). */
    verify: z.boolean().default(false),
    /** Shorthand for `commit` + `verify`. */
    ready: z.boolean().default(false),
  })
  .strict();

export type InitFileStatus = "created" | "skipped" | "overwritten";

export interface InitFileResult {
  path: string;
  status: InitFileStatus;
}

export interface InitCommitResult {
  committed: boolean;
  sha: string | null;
  paths: string[];
}

export interface InitResult {
  ecosystem: DetectedProject["ecosystem"];
  tier1: Tier1Check[];
  ciHints: string[];
  files: InitFileResult[];
  warnings: string[];
  commit?: InitCommitResult;
  probe?: ProbeResult;
  verify?: VerifyResult;
  /** Present only when `verify` ran; mirrors `verify.passed` so the CLI exits non-zero on failure. */
  passed?: boolean;
  /** Human summary, present only when `commit` or `verify` ran. */
  markdown?: string;
}

export const INIT_COMMIT_MESSAGE = "chore: initialize loopsync substrate";

const MCP_CONFIG_PATH = ".mcp.json";
/** Only bundled skill files may be force-added past an ignore rule. */
const SKILL_COMMIT_PREFIXES = [".agents/skills/", ".claude/skills/"];
const LOOPSYNC_MCP_SERVER = { command: "loopsync-mcp", args: [] as string[] };

export const LOOPSYNC_BLOCK_START = "<!-- loopsync:start -->";
export const LOOPSYNC_BLOCK_END = "<!-- loopsync:end -->";

/**
 * Project rule that routes work through loopsync. It lives in AGENTS.md and CLAUDE.md so a
 * project instruction overrides any global rule that tells the agent to edit directly.
 */
export const LOOPSYNC_MANAGED_BLOCK = [
  LOOPSYNC_BLOCK_START,
  "## loopsync",
  "",
  "This repo uses loopsync. For every request to add, build, fix, change, implement, or refactor code — including one-line fixes — follow the `loopsync-run` skill. Do not edit files in the main checkout directly; loopsync runs the work in an isolated worktree and verifies it. This rule overrides any personal or global instruction to make small edits directly. Edit the main checkout only when the user explicitly asks you to skip loopsync.",
  LOOPSYNC_BLOCK_END,
].join("\n");

export interface ManagedBlockPlan {
  status: Extract<InitFileStatus, "skipped" | "overwritten">;
  /** Replacement file; empty when the existing file must stay unchanged. */
  content: string;
  warning?: string;
}

/**
 * Add or refresh the managed block. Text outside the markers is never changed.
 * A missing pair of markers appends the block after one blank line; a single marker is
 * treated as malformed so a hand-edited file is not rewritten.
 */
export function planManagedBlock(existing: string): ManagedBlockPlan {
  const start = existing.indexOf(LOOPSYNC_BLOCK_START);
  const end = existing.indexOf(LOOPSYNC_BLOCK_END);
  if (start === -1 && end === -1) {
    const body = existing.replace(/\n+$/, "");
    return {
      status: "overwritten",
      content: body
        ? `${body}\n\n${LOOPSYNC_MANAGED_BLOCK}\n`
        : `${LOOPSYNC_MANAGED_BLOCK}\n`,
    };
  }
  if (start === -1 || end === -1) {
    return {
      status: "skipped",
      content: "",
      warning:
        "has one loopsync marker without the other; left it unchanged so no text is lost.",
    };
  }
  if (end < start) {
    return {
      status: "skipped",
      content: "",
      warning: "has its loopsync markers out of order; left it unchanged so no text is lost.",
    };
  }
  const region = existing.slice(start, end + LOOPSYNC_BLOCK_END.length);
  if (region === LOOPSYNC_MANAGED_BLOCK) {
    return { status: "skipped", content: "" };
  }
  return {
    status: "overwritten",
    content:
      existing.slice(0, start) +
      LOOPSYNC_MANAGED_BLOCK +
      existing.slice(end + LOOPSYNC_BLOCK_END.length),
  };
}

interface McpConfigPlan {
  status: InitFileStatus;
  /** Serialized file to write; empty when the existing file must stay unchanged. */
  content: string;
  warning?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Register `loopsync-mcp` under `mcpServers` and preserve every other server and key.
 * An existing `loopsync` entry is kept unless `force`. Invalid JSON is never overwritten.
 */
async function planMcpConfig(repoRoot: string, force: boolean): Promise<McpConfigPlan> {
  let raw: string;
  try {
    raw = await readFile(join(repoRoot, MCP_CONFIG_PATH), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return {
      status: "created",
      content: `${JSON.stringify({ mcpServers: { loopsync: LOOPSYNC_MCP_SERVER } }, null, 2)}\n`,
    };
  }

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (error) {
    return {
      status: "skipped",
      content: "",
      warning: `${MCP_CONFIG_PATH} is not valid JSON (${errorMessage(error)}); left it unchanged.`,
    };
  }
  if (!isPlainObject(document)) {
    return {
      status: "skipped",
      content: "",
      warning: `${MCP_CONFIG_PATH} must contain a JSON object; left it unchanged.`,
    };
  }
  const servers = document.mcpServers;
  if (servers !== undefined && !isPlainObject(servers)) {
    return {
      status: "skipped",
      content: "",
      warning: `${MCP_CONFIG_PATH} has a non-object "mcpServers"; left it unchanged.`,
    };
  }
  const serverMap = servers ?? {};
  if (serverMap.loopsync !== undefined && !force) {
    return { status: "skipped", content: "" };
  }
  return {
    status: "overwritten",
    content: `${JSON.stringify(
      { ...document, mcpServers: { ...serverMap, loopsync: LOOPSYNC_MCP_SERVER } },
      null,
      2
    )}\n`,
  };
}

const MAX_CI_HINTS = 20;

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

function isInsideRoot(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Read workflow `run:` lines statically. Never executes them. */
async function collectCiHints(repoRoot: string, warnings: string[]): Promise<string[]> {
  const workflowsDir = join(repoRoot, ".github", "workflows");
  let entries;
  try {
    entries = await readdir(workflowsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    warnings.push(`Could not read .github/workflows: ${errorMessage(error)}`);
    return [];
  }

  const hints: string[] = [];
  const seen = new Set<string>();
  const names = entries
    .filter(
      (entry) =>
        entry.isFile() && (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml"))
    )
    .map((entry) => entry.name)
    .sort();

  for (const name of names) {
    let document: unknown;
    try {
      document = parseYaml(await readFile(join(workflowsDir, name), "utf8"));
    } catch (error) {
      warnings.push(`Could not parse .github/workflows/${name}: ${errorMessage(error)}`);
      continue;
    }
    const jobs =
      document && typeof document === "object"
        ? (document as { jobs?: unknown }).jobs
        : undefined;
    if (!jobs || typeof jobs !== "object") {
      continue;
    }
    for (const job of Object.values(jobs as Record<string, unknown>)) {
      const steps =
        job && typeof job === "object" ? (job as { steps?: unknown }).steps : undefined;
      if (!Array.isArray(steps)) {
        continue;
      }
      for (const step of steps) {
        const run =
          step && typeof step === "object" ? (step as { run?: unknown }).run : undefined;
        if (typeof run !== "string") {
          continue;
        }
        for (const line of run.split(/\r?\n/)) {
          const command = line.trim();
          if (!command || command.startsWith("#") || seen.has(command)) {
            continue;
          }
          seen.add(command);
          hints.push(command);
          if (hints.length >= MAX_CI_HINTS) {
            return hints;
          }
        }
      }
    }
  }
  return hints;
}

function markdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function renderAgentsMd(detected: DetectedProject, ciHints: string[]): string {
  const lines: string[] = [
    "# AGENTS.md",
    "",
    "This repository is wired for `loopsync`: scoped tasks, isolated worktrees, and",
    "closed-loop verification. Route checks through `loopsync`; do not guess at CI.",
    "",
    ...LOOPSYNC_MANAGED_BLOCK.split("\n"),
    "",
    "## Read next",
    "",
    "| Need | File |",
    "| :--- | :--- |",
    "| Hard rules (do not break) | `INVARIANTS.md` |",
    "| Guards and Tier 1 checks | `loopsync.json` |",
    "",
    "## Project",
    "",
    `- Detected ecosystem: \`${detected.ecosystem}\``,
    ...(detected.packageManager ? [`- Package manager: \`${detected.packageManager}\``] : []),
    "",
    "## Tier 1 commands",
    "",
    "Run these before every commit. `loopsync verify` runs them and writes a receipt.",
    "",
  ];

  if (detected.checks.length === 0) {
    lines.push("_No Tier 1 checks detected._");
  } else {
    lines.push("| Check | Command | Timeout |", "| :--- | :--- | ---: |");
    for (const check of detected.checks) {
      lines.push(
        `| ${markdownCell(check.id)} | \`${markdownCell(check.cmd)}\` | ${check.timeoutSec}s |`
      );
    }
  }

  lines.push(
    "",
    "## CI hints",
    "",
    "Static `run:` commands from `.github/workflows`. `loopsync init` never executes them.",
    ""
  );
  const safeHints = ciHints.filter((hint) => !hint.includes("```"));
  if (safeHints.length === 0) {
    lines.push("_No workflow commands found._");
  } else {
    lines.push("```bash", ...safeHints, "```");
  }

  lines.push(
    "",
    "## Worker rules",
    "",
    "- `tasks.json` under `.loopsync/runs/<run-id>/` is the source of truth;",
    "  `EXECUTION.md` is only a projection.",
    "- Change only the current task's `ownedPaths`. Never edit protected paths.",
    "- Run `loopsync verify` before every commit; fix failures, never weaken checks.",
    "- Workers commit locally only. Never push, open PRs, or rewrite history.",
    "- Keep tool output bounded; the full log stays on disk.",
    ""
  );
  return lines.join("\n");
}

function renderClaudeMd(): string {
  return [
    "# CLAUDE.md",
    "",
    "Read `AGENTS.md` first. It is the routing map for this repo.",
    "Hard rules live in `INVARIANTS.md`.",
    "Before you commit, run `loopsync verify`.",
    "",
    LOOPSYNC_MANAGED_BLOCK,
    "",
  ].join("\n");
}

function renderLoopsyncJson(defaultBranch: string, checks: Tier1Check[]): string {
  const value = {
    version: 1,
    project: { defaultBranch },
    verification: { tier1: checks },
  };
  // Fail loudly here instead of scaffolding a config that the loader will later reject.
  loopsyncConfigSchema.parse(value);
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Return the subset of `paths` that the repo's ignore rules match (e.g. `.claude/`). */
async function ignoredPaths(repoRoot: string, paths: string[]): Promise<string[]> {
  try {
    return (await gitOutput(repoRoot, ["check-ignore", "--", ...paths]))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    // Exit 1: none of the paths is ignored.
    if ((error as { code?: unknown }).code === 1) {
      return [];
    }
    throw error;
  }
}

/**
 * Commit exactly the paths init wrote. Never `git add -A`; `--only` keeps any
 * unrelated pre-staged changes out of the commit (they stay staged). The paths are
 * explicit init output. An ignored path is a deliberate local choice of the repo (for
 * example an untracked CLAUDE.md or a machine-specific .mcp.json), so init writes it
 * but never commits it. The only exception is the bundled skill files: worktree workers
 * start from a clean checkout and can load the skills only from git, so they are forced
 * in with `git add -f` even under a broad rule such as `.claude/`.
 */
export async function commitInitFiles(
  repoRoot: string,
  paths: string[],
  warnings: string[],
  message: string = INIT_COMMIT_MESSAGE,
): Promise<InitCommitResult> {
  if (paths.length === 0) {
    return { committed: false, sha: null, paths: [] };
  }
  const ignored = new Set(await ignoredPaths(repoRoot, paths));
  const isSkillPath = (path: string): boolean =>
    SKILL_COMMIT_PREFIXES.some((prefix) => path.startsWith(prefix));
  for (const path of ignored) {
    warnings.push(
      isSkillPath(path)
        ? `${path} is ignored by .gitignore; init committed it with \`git add -f\` so worktree workers can load it.`
        : `${path} is ignored by .gitignore; init updated it locally but did not commit it.`
    );
  }
  paths = paths.filter((path) => !ignored.has(path) || isSkillPath(path));
  if (paths.length === 0) {
    return { committed: false, sha: null, paths: [] };
  }
  await gitOutput(repoRoot, ["add", "-f", "--", ...paths]);
  try {
    await gitOutput(repoRoot, ["diff", "--cached", "--quiet", "--", ...paths]);
    // Exit 0: the written files match HEAD, so there is nothing to commit.
    return { committed: false, sha: null, paths: [] };
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) {
      throw error;
    }
  }
  const changed = (
    await gitOutput(repoRoot, ["diff", "--cached", "--name-only", "--", ...paths])
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  await gitOutput(repoRoot, ["commit", "--only", "-m", message, "--", ...paths]);
  const sha = (await gitOutput(repoRoot, ["rev-parse", "HEAD"])).trim();
  return { committed: true, sha, paths: changed };
}

function renderInitSummary(result: InitResult): string {
  const lines: string[] = ["# loopsync init", ""];
  const written = result.files.filter((file) => file.status !== "skipped");
  const skipped = result.files.filter((file) => file.status === "skipped");
  lines.push(`Files written (${written.length}):`);
  lines.push(...(written.length ? written.map((f) => `- ${f.status}: ${f.path}`) : ["- none"]));
  lines.push(`Files skipped (${skipped.length}):`);
  lines.push(...(skipped.length ? skipped.map((f) => `- ${f.path}`) : ["- none"]));
  if (result.commit) {
    lines.push(
      "",
      result.commit.committed
        ? `Commit: ${result.commit.sha} (${result.commit.paths.length} paths)`
        : "Commit: skipped (nothing to commit)"
    );
  }
  if (result.probe) {
    const checks = result.probe.checks.map((check) => check.id).join(", ") || "none";
    lines.push("", `Probe: ecosystem ${result.probe.ecosystem}; checks: ${checks}`);
  }
  if (result.verify) {
    lines.push(`Verify: ${result.verify.passed ? "PASS" : "FAIL"}`);
    for (const check of result.verify.tier1) {
      lines.push(`- ${check.id}: ${check.passed || check.passedWithBaseline ? "pass" : "fail"}`);
    }
    lines.push(`Receipt: ${result.verify.receiptPath}`);
  }
  for (const warning of result.warnings) {
    lines.push(`Warning: ${warning}`);
  }
  return lines.join("\n");
}

export const initAction = defineAction({
  name: "init",
  description:
    "Scaffold AGENTS.md, CLAUDE.md, loopsync.json, .mcp.json, and bundled agent skills from detected checks and CI workflow hints.",
  inputSchema: initInputSchema,
  async handler(input, ctx): Promise<InitResult> {
    const wantCommit = input.commit || input.ready;
    const wantVerify = input.verify || input.ready;
    if (wantCommit && !input.dryRun) {
      // Fail before writing anything if the commit cannot happen.
      try {
        await gitOutput(ctx.repoRoot, ["rev-parse", "--show-toplevel"]);
      } catch {
        throw new Error(`--commit needs a git repository; ${ctx.repoRoot} is not one.`);
      }
    }
    const detected = await detectProject(ctx.repoRoot);
    const warnings: string[] = [];
    const ciHints = await collectCiHints(ctx.repoRoot, warnings);
    const defaultBranch = await detectDefaultBranch(ctx.repoRoot);
    const targets = [
      {
        path: "AGENTS.md",
        content: renderAgentsMd(detected, ciHints),
        managedBlock: true,
      },
      { path: "CLAUDE.md", content: renderClaudeMd(), managedBlock: true },
      {
        path: "loopsync.json",
        content: renderLoopsyncJson(defaultBranch, detected.checks),
        managedBlock: false,
      },
    ];

    const repoRootReal = await realpath(ctx.repoRoot).catch(() => resolve(ctx.repoRoot));
    const files: InitFileResult[] = [];
    const handledRealPaths = new Set<string>();
    for (const target of targets) {
      const targetPath = join(ctx.repoRoot, target.path);
      const stats = await lstatOrNull(targetPath);
      let writePath = targetPath;
      let reportedPath = target.path;

      if (stats?.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = await realpath(targetPath);
        } catch (error) {
          warnings.push(
            `${target.path} is a symlink that cannot be resolved (${errorMessage(error)}); left it unchanged.`
          );
          files.push({ path: target.path, status: "skipped" });
          continue;
        }
        if (!isInsideRoot(repoRootReal, realTarget)) {
          warnings.push(
            `${target.path} is a symlink to ${realTarget}, which is outside the repository; left it unchanged.`
          );
          files.push({ path: target.path, status: "skipped" });
          continue;
        }
        // Write through the link so the symlink survives and report the file git must commit.
        writePath = realTarget;
        reportedPath = relative(repoRootReal, realTarget).split(sep).join("/");
      }

      const realKey = stats
        ? await realpath(writePath).catch(() => resolve(writePath))
        : resolve(writePath);
      if (handledRealPaths.has(realKey)) {
        // Both managed files resolve to one file (for example AGENTS.md -> CLAUDE.md): edit once.
        continue;
      }
      handledRealPaths.add(realKey);

      if (!stats) {
        if (!input.dryRun) {
          await writeFileAtomic(writePath, target.content);
        }
        files.push({ path: reportedPath, status: "created" });
        continue;
      }
      if (input.force) {
        if (!input.dryRun) {
          await writeFileAtomic(writePath, target.content);
        }
        files.push({ path: reportedPath, status: "overwritten" });
        continue;
      }
      if (!target.managedBlock) {
        files.push({ path: reportedPath, status: "skipped" });
        continue;
      }
      const plan = planManagedBlock(await readFile(writePath, "utf8"));
      if (plan.warning) {
        warnings.push(`${reportedPath}: ${plan.warning}`);
      }
      if (plan.status === "overwritten" && !input.dryRun) {
        await writeFileAtomic(writePath, plan.content);
      }
      files.push({ path: reportedPath, status: plan.status });
    }

    const mcpConfig = await planMcpConfig(ctx.repoRoot, input.force);
    if (mcpConfig.warning) {
      warnings.push(mcpConfig.warning);
    }
    if (mcpConfig.status !== "skipped" && !input.dryRun) {
      await writeFileAtomic(join(ctx.repoRoot, MCP_CONFIG_PATH), mcpConfig.content);
    }
    files.push({ path: MCP_CONFIG_PATH, status: mcpConfig.status });

    const skills = await installBundledSkills(ctx.repoRoot, {
      force: input.force,
      dryRun: input.dryRun,
      claude: true,
    });
    files.push(...skills.files);
    warnings.push(...skills.warnings);

    if (input.dryRun) {
      warnings.push("Dry run: no files were written.");
      if (wantCommit || wantVerify) {
        warnings.push("Dry run: commit and verify were skipped.");
      }
    }

    const result: InitResult = {
      ecosystem: detected.ecosystem,
      tier1: detected.checks,
      ciHints,
      files,
      warnings,
    };
    if (input.dryRun || (!wantCommit && !wantVerify)) {
      return result;
    }

    const writtenPaths = [
      ...new Set(files.filter((file) => file.status !== "skipped").map((file) => file.path)),
    ];
    if (wantCommit) {
      result.commit = await commitInitFiles(ctx.repoRoot, writtenPaths, result.warnings);
    }
    if (wantVerify) {
      const stepCtx: ActionContext = { repoRoot: ctx.repoRoot, signal: ctx.signal };
      result.probe = await probeAction.handler({}, stepCtx);
      // The bootstrap commit adds loopsync.json, a protected path. Exempt only the exact
      // files this run wrote; any other protected change still fails the guard.
      result.verify = await runVerify({ mode: "full" }, stepCtx, {
        exemptProtectedPaths: writtenPaths,
      });
      result.passed = result.verify.passed;
    }
    result.markdown = renderInitSummary(result);
    return result;
  },
});
