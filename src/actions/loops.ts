import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import { defineAction, type ActionContext } from "./define-action.js";
import { prAction } from "./pr.js";
import { startAction } from "./start.js";
import { runVerify } from "./verify.js";
import {
  DEFAULT_WAVE_DEPS,
  executeWave,
  waveInputSchema,
  type WaveDeps,
} from "./wave.js";
import { harnessNames } from "../harnesses/index.js";
import { runGh } from "../git/github.js";
import { readTasks } from "../state/store.js";

export const loopConfigSchema = z
  .object({
    trigger: z.object({ label: z.string().min(1) }).strict(),
    harness: z.enum(harnessNames).default("claude"),
    maxIssues: z.number().int().min(1).default(1),
  })
  .strict();

export type LoopConfig = z.infer<typeof loopConfigSchema>;

export interface LoopDefinition {
  name: string;
  /** 1-based line of the `## <name>` header. */
  line: number;
  config: LoopConfig;
  /** Free Markdown after the yaml block, appended to the worker prompt suffix. */
  promptSuffix: string;
}

export const loopsInputSchema = z
  .object({
    op: z.enum(["list", "run"]),
    name: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
  })
  .strict();

export type LoopsInput = z.infer<typeof loopsInputSchema>;

export interface LoopSummary {
  name: string;
  line: number;
  trigger: { label: string };
  harness: LoopConfig["harness"];
  maxIssues: number;
}

export interface LoopsListResult {
  op: "list";
  path: string;
  loops: LoopSummary[];
}

export type LoopOutcome = "pr_opened" | "aborted" | "skipped" | "failed";

export interface LoopIssueResult {
  issue: number;
  title: string;
  url: string;
  runId?: string;
  outcome: LoopOutcome;
  prUrl?: string;
  reason?: string;
}

export interface LoopDryRunIssue {
  issue: number;
  title: string;
  url: string;
  runId: string;
  steps: string[];
}

export interface LoopsRunResult {
  op: "run";
  loop: string;
  dryRun: boolean;
  results: LoopIssueResult[];
  plan: LoopDryRunIssue[];
  stoppedEarly: boolean;
}

export type LoopsResult = LoopsListResult | LoopsRunResult;

export type GhRunner = (cwd: string, args: string[]) => Promise<string>;

export interface LoopsDeps {
  /** Passed to `wave`; tests replace the 5-second stagger. */
  waveDeps: WaveDeps;
  /** gh runner used for loops' own issue and PR queries. */
  gh: GhRunner;
}

export const DEFAULT_LOOPS_DEPS: LoopsDeps = {
  waveDeps: { delay: DEFAULT_WAVE_DEPS.delay },
  gh: runGh,
};

export function loopsPath(repoRoot: string): string {
  return join(repoRoot, "LOOPS.md");
}

interface RawSection {
  name: string;
  line: number;
  lines: string[];
}

function isClosingFence(line: string, marker: string): boolean {
  if (line.length < marker.length) {
    return false;
  }
  const char = marker[0];
  return [...line].every((candidate) => candidate === char);
}

function fenceOpen(line: string): { marker: string; info: string } | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  return { marker: match[1] ?? "```", info: (match[2] ?? "").trim().toLowerCase() };
}

/** Split on `## <name>` headers while ignoring headings inside fenced code blocks. */
function splitSections(source: string): RawSection[] {
  const lines = source.split(/\r?\n/);
  const sections: RawSection[] = [];
  let current: RawSection | null = null;
  let fence: string | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (fence) {
      current?.lines.push(line);
      if (isClosingFence(trimmed, fence)) {
        fence = null;
      }
      continue;
    }
    const open = fenceOpen(trimmed);
    if (open) {
      fence = open.marker;
      current?.lines.push(line);
      continue;
    }
    const header = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
    if (header) {
      current = { name: header[1] ?? "", line: index + 1, lines: [] };
      sections.push(current);
      continue;
    }
    current?.lines.push(line);
  }
  return sections;
}

interface YamlBlock {
  yaml: string;
  contentLine: number;
  body: string;
}

function extractYamlBlock(section: RawSection): YamlBlock {
  for (let index = 0; index < section.lines.length; index += 1) {
    const open = fenceOpen((section.lines[index] ?? "").trim());
    if (!open) {
      continue;
    }
    let end = -1;
    for (let cursor = index + 1; cursor < section.lines.length; cursor += 1) {
      if (isClosingFence((section.lines[cursor] ?? "").trim(), open.marker)) {
        end = cursor;
        break;
      }
    }
    const fenceLine = section.line + 1 + index;
    if (end < 0) {
      throw new Error(
        `LOOPS.md:${fenceLine}: loop ${JSON.stringify(section.name)} has an unclosed fenced block`
      );
    }
    if (open.info === "yaml" || open.info === "yml") {
      return {
        yaml: section.lines.slice(index + 1, end).join("\n"),
        contentLine: fenceLine + 1,
        body: section.lines.slice(end + 1).join("\n").trim(),
      };
    }
    index = end;
  }
  throw new Error(
    `LOOPS.md:${section.line}: loop ${JSON.stringify(section.name)} has no fenced yaml block`
  );
}

function firstLine(text: string, maxChars = 300): string {
  const line = text.split("\n")[0] ?? "";
  return line.length <= maxChars ? line : `${line.slice(0, maxChars)}…`;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

/**
 * Parse and validate `LOOPS.md`. Errors name the loop and the file line so a malformed
 * committed file fails loudly instead of silently skipping work.
 */
export function parseLoopsMd(source: string): LoopDefinition[] {
  const sections = splitSections(source);
  const seen = new Map<string, number>();
  const loops: LoopDefinition[] = [];

  for (const section of sections) {
    const firstLineNumber = seen.get(section.name);
    if (firstLineNumber !== undefined) {
      throw new Error(
        `LOOPS.md:${section.line}: duplicate loop name ${JSON.stringify(section.name)} ` +
          `(first defined at line ${firstLineNumber})`
      );
    }
    seen.set(section.name, section.line);

    const block = extractYamlBlock(section);
    const lineCounter = new LineCounter();
    const document = parseDocument(block.yaml, { lineCounter });
    if (document.errors.length > 0) {
      const error = document.errors[0];
      const relativeLine = error?.linePos?.[0]?.line ?? 1;
      const errorLine = block.contentLine + relativeLine - 1;
      throw new Error(
        `LOOPS.md:${errorLine}: loop ${JSON.stringify(section.name)} has invalid YAML: ` +
          firstLine(error?.message ?? "unknown YAML error")
      );
    }

    let raw: unknown;
    try {
      raw = document.toJS();
    } catch (error) {
      throw new Error(
        `LOOPS.md:${section.line}: loop ${JSON.stringify(section.name)} has invalid YAML: ` +
          firstLine(error instanceof Error ? error.message : String(error))
      );
    }

    const parsed = loopConfigSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `LOOPS.md:${section.line}: loop ${JSON.stringify(section.name)} has invalid config: ` +
          formatZodIssues(parsed.error)
      );
    }

    loops.push({
      name: section.name,
      line: section.line,
      config: parsed.data,
      promptSuffix: block.body,
    });
  }
  return loops;
}

export async function loadLoops(repoRoot: string): Promise<LoopDefinition[]> {
  const path = loopsPath(repoRoot);
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `LOOPS.md not found at ${path}. Add a LOOPS.md with one "## <name>" section per loop.`
      );
    }
    throw error;
  }
  return parseLoopsMd(source);
}

interface OpenIssue {
  number: number;
  title: string;
  url: string;
}

async function listOpenIssues(
  gh: GhRunner,
  repoRoot: string,
  label: string,
  limit: number
): Promise<OpenIssue[]> {
  const raw = await gh(repoRoot, [
    "issue",
    "list",
    "--label",
    label,
    "--state",
    "open",
    "--json",
    "number,title,url",
    "--limit",
    String(limit),
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("gh issue list returned invalid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("gh issue list did not return an array");
  }
  return parsed.map((entry, index) => {
    const record = (entry ?? {}) as { number?: unknown; title?: unknown; url?: unknown };
    if (typeof record.number !== "number" || typeof record.title !== "string") {
      throw new Error(`gh issue list returned an invalid issue at index ${index}`);
    }
    return {
      number: record.number,
      title: record.title,
      url: typeof record.url === "string" ? record.url : "",
    };
  });
}

async function findOpenPr(
  gh: GhRunner,
  repoRoot: string,
  branch: string
): Promise<number | null> {
  const raw = await gh(repoRoot, [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number",
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`gh pr list returned invalid JSON for branch ${branch}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`gh pr list did not return an array for branch ${branch}`);
  }
  const first = parsed.find(
    (entry) => typeof (entry as { number?: unknown } | null)?.number === "number"
  ) as { number?: number } | undefined;
  return first?.number ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedReason(text: string, maxChars = 500): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars)}…`;
}

function runIdForIssue(issueNumber: number): string {
  return `issue-${issueNumber}`;
}

async function allTasksDone(repoRoot: string, runId: string): Promise<boolean> {
  const tasks = await readTasks(repoRoot, runId);
  return tasks.tasks.every(
    (task) => task.status === "completed" || task.status === "skipped"
  );
}

interface WaveLoopResult {
  aborted: boolean;
  reason?: string;
}

/** Run waves until every task is done, or a circuit breaker aborts the run. */
async function runWavesToCompletion(
  loop: LoopDefinition,
  runId: string,
  ctx: ActionContext,
  deps: LoopsDeps
): Promise<WaveLoopResult> {
  const input = waveInputSchema.parse({
    runId,
    harness: loop.config.harness,
    ...(loop.promptSuffix ? { promptSuffix: loop.promptSuffix } : {}),
  });
  for (;;) {
    const result = await executeWave(input, ctx, deps.waveDeps);
    if (result.action === "aborted") {
      return { aborted: true, reason: result.abortReason ?? "circuit breaker tripped" };
    }
    if (await allTasksDone(ctx.repoRoot, runId)) {
      return { aborted: false };
    }
    if (result.action === "none" || result.action === "planned") {
      return { aborted: false };
    }
    // `advanced` with tasks left, or `failed` with retries left: run another wave.
  }
}

function issueResult(
  issue: OpenIssue,
  outcome: LoopOutcome,
  extras: { runId?: string; prUrl?: string; reason?: string } = {}
): LoopIssueResult {
  return {
    issue: issue.number,
    title: issue.title,
    url: issue.url,
    ...(extras.runId ? { runId: extras.runId } : {}),
    outcome,
    ...(extras.prUrl ? { prUrl: extras.prUrl } : {}),
    ...(extras.reason ? { reason: extras.reason } : {}),
  };
}

function dryRunSteps(loop: LoopDefinition, runId: string): string[] {
  return [
    `start --issue ${runId.slice("issue-".length)} --run-id ${runId}`,
    `wave --run-id ${runId} --harness ${loop.config.harness} (repeat until all tasks are done)`,
    `verify --run-id ${runId}`,
    `pr --run-id ${runId}`,
  ];
}

export async function executeLoops(
  input: LoopsInput,
  ctx: ActionContext,
  deps: LoopsDeps = DEFAULT_LOOPS_DEPS
): Promise<LoopsResult> {
  const repoRoot = ctx.repoRoot;
  const loops = await loadLoops(repoRoot);

  if (input.op === "list") {
    return {
      op: "list",
      path: loopsPath(repoRoot),
      loops: loops.map((loop) => ({
        name: loop.name,
        line: loop.line,
        trigger: { label: loop.config.trigger.label },
        harness: loop.config.harness,
        maxIssues: loop.config.maxIssues,
      })),
    };
  }

  if (!input.name) {
    throw new Error("loops run requires a loop name: loopsync loops run <name>");
  }
  const loop = loops.find((entry) => entry.name === input.name);
  if (!loop) {
    const available = loops.map((entry) => entry.name).join(", ") || "none";
    throw new Error(
      `Loop ${JSON.stringify(input.name)} not found in LOOPS.md (available: ${available})`
    );
  }

  const listed = await listOpenIssues(
    deps.gh,
    repoRoot,
    loop.config.trigger.label,
    // Over-fetch so issues that already have an open PR do not use up the quota.
    Math.min(100, loop.config.maxIssues * 5 + 10)
  );
  const skipped: LoopIssueResult[] = [];
  const selected: OpenIssue[] = [];
  for (const issue of listed) {
    const runId = runIdForIssue(issue.number);
    const branch = `loopsync/${runId}`;
    const prNumber = await findOpenPr(deps.gh, repoRoot, branch);
    if (prNumber !== null) {
      skipped.push(
        issueResult(issue, "skipped", {
          runId,
          reason: `open PR #${prNumber} for ${branch}`,
        })
      );
      continue;
    }
    selected.push(issue);
    if (selected.length >= loop.config.maxIssues) {
      break;
    }
  }

  if (input.dryRun) {
    return {
      op: "run",
      loop: loop.name,
      dryRun: true,
      results: skipped,
      plan: selected.map((issue) => {
        const runId = runIdForIssue(issue.number);
        return {
          issue: issue.number,
          title: issue.title,
          url: issue.url,
          runId,
          steps: dryRunSteps(loop, runId),
        };
      }),
      stoppedEarly: false,
    };
  }

  const results: LoopIssueResult[] = [...skipped];
  let stoppedEarly = false;

  for (const issue of selected) {
    const runId = runIdForIssue(issue.number);
    try {
      const started = await startAction.handler({ issue: issue.number, runId }, ctx);
      const wave = await runWavesToCompletion(loop, runId, ctx, deps);
      if (wave.aborted) {
        results.push(
          issueResult(issue, "aborted", {
            runId,
            reason: boundedReason(wave.reason ?? "circuit breaker tripped"),
          })
        );
        stoppedEarly = true;
        break;
      }

      const verified = await runVerify(
        { runId, mode: "full" },
        { repoRoot, cwd: started.worktreePath }
      );
      if (!verified.passed) {
        results.push(
          issueResult(issue, "failed", { runId, reason: "verification failed after the final wave" })
        );
        continue;
      }

      const published = await prAction.handler(
        { runId },
        { repoRoot, cwd: started.worktreePath }
      );
      results.push(
        issueResult(issue, "pr_opened", {
          runId,
          ...(published.url ? { prUrl: published.url } : {}),
        })
      );
    } catch (error) {
      results.push(
        issueResult(issue, "failed", { runId, reason: boundedReason(errorMessage(error)) })
      );
    }
  }

  return {
    op: "run",
    loop: loop.name,
    dryRun: false,
    results,
    plan: [],
    stoppedEarly,
  };
}

export const loopsAction = defineAction({
  name: "loops",
  description:
    "List or run LOOPS.md label-triggered loops: start, wave to completion, verify, then open a Draft PR.",
  inputSchema: loopsInputSchema,
  handler: (input, ctx) => executeLoops(loopsInputSchema.parse(input), ctx),
});
