import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { defineAction } from "./define-action.js";
import {
  detectProject,
  loopsyncConfigSchema,
  type DetectedProject,
  type Tier1Check,
} from "../adapters/detector.js";
import { currentBranchName, gitOutput } from "../git/drift.js";
import { installBundledSkills } from "../harnesses/skills.js";
import { writeFileAtomic } from "../state/store.js";

export const initInputSchema = z
  .object({
    force: z.boolean().default(false),
    dryRun: z.boolean().default(false),
  })
  .strict();

export type InitFileStatus = "created" | "skipped" | "overwritten";

export interface InitFileResult {
  path: string;
  status: InitFileStatus;
}

export interface InitResult {
  ecosystem: DetectedProject["ecosystem"];
  tier1: Tier1Check[];
  ciHints: string[];
  files: InitFileResult[];
  warnings: string[];
}

const MAX_CI_HINTS = 20;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** origin/HEAD wins, then the current branch, then `main`. Git stays optional. */
async function detectDefaultBranch(repoRoot: string): Promise<string> {
  try {
    const remoteHead = (
      await gitOutput(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    ).trim();
    if (remoteHead) {
      return remoteHead.replace(/^origin\//, "");
    }
  } catch {
    // No origin/HEAD; keep looking.
  }
  try {
    const branch = await currentBranchName(repoRoot);
    if (branch) {
      return branch;
    }
  } catch {
    // Not a git repo, or no current branch.
  }
  return "main";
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

export const initAction = defineAction({
  name: "init",
  description:
    "Scaffold AGENTS.md, CLAUDE.md, loopsync.json, and bundled agent skills from detected checks and CI workflow hints.",
  inputSchema: initInputSchema,
  async handler(input, ctx): Promise<InitResult> {
    const detected = await detectProject(ctx.repoRoot);
    const warnings: string[] = [];
    const ciHints = await collectCiHints(ctx.repoRoot, warnings);
    const defaultBranch = await detectDefaultBranch(ctx.repoRoot);
    const targets = [
      { path: "AGENTS.md", content: renderAgentsMd(detected, ciHints) },
      { path: "CLAUDE.md", content: renderClaudeMd() },
      { path: "loopsync.json", content: renderLoopsyncJson(defaultBranch, detected.checks) },
    ];

    const files: InitFileResult[] = [];
    for (const target of targets) {
      const existing = await exists(join(ctx.repoRoot, target.path));
      if (existing && !input.force) {
        files.push({ path: target.path, status: "skipped" });
        continue;
      }
      if (!input.dryRun) {
        await writeFileAtomic(join(ctx.repoRoot, target.path), target.content);
      }
      files.push({ path: target.path, status: existing ? "overwritten" : "created" });
    }

    const skills = await installBundledSkills(ctx.repoRoot, {
      force: input.force,
      dryRun: input.dryRun,
      claude: true,
    });
    files.push(...skills.files);
    warnings.push(...skills.warnings);

    if (input.dryRun) {
      warnings.push("Dry run: no files were written.");
    }

    return {
      ecosystem: detected.ecosystem,
      tier1: detected.checks,
      ciHints,
      files,
      warnings,
    };
  },
});
