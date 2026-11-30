import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { tier3ConfigSchema, type Tier3Config } from "../adapters/detector.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { writeFileAtomic, type Tier2Receipt } from "../state/store.js";
import { truncateLoudly, type CommandResult } from "./tier1.js";
import { redactText } from "./tier2.js";

const execFileAsync = promisify(execFile);

export const MAX_GIT_DIFF_STAT_CHARS = 4000;
export const MAX_GIT_DIFF_HUNKS_CHARS = 12000;
const MAX_TIER1_EXCERPT_CHARS = 600;
const MAX_TIER2_ANOMALY_CHARS = 400;
const MAX_EVIDENCE_REF_CHARS = 200;
const MAX_RATIONALE_CHARS = 400;

export interface AcceptanceCriterion {
  id: string;
  text: string;
}

export interface EvidenceTier2Artifact {
  route: string;
  kind: string;
  sha256: string;
  bytes: number;
}

export interface EvidenceTier2Anomaly {
  severity: string;
  source: string;
  message: string;
}

export interface EvidenceTier2 {
  status: string;
  artifacts: EvidenceTier2Artifact[];
  anomalies: EvidenceTier2Anomaly[];
}

/**
 * The only evidence a judge may see. Keep this list explicit: no transcripts,
 * no agent reasoning, no summaries. `assertEvidenceIndependence` enforces it.
 */
export const EVIDENCE_BUNDLE_KEYS = [
  "runId",
  "commitSha",
  "criteria",
  "gitDiffStat",
  "gitDiffHunks",
  "tier1Results",
  "tier2Artifacts",
] as const;

export interface EvidenceTier1Result {
  id: string;
  passed: boolean;
  exitCode: number;
  excerpt: string;
}

export interface EvidenceBundle {
  runId: string;
  commitSha: string;
  criteria: AcceptanceCriterion[];
  gitDiffStat: string;
  gitDiffHunks: string;
  tier1Results: EvidenceTier1Result[];
  tier2Artifacts: EvidenceTier2 | null;
}

export interface CriterionVerdict {
  criterionId: string;
  verdict: "pass" | "fail" | "uncertain";
  confidence: number;
  evidenceRefs: string[];
  rationale?: string;
}

export interface JudgeResult {
  overallVerdict: "pass" | "fail" | "escalate" | "skipped";
  mode: Tier3Config["mode"];
  model: string;
  verdicts: CriterionVerdict[];
  latencyMs: number;
  estimatedCostUsd: number;
  reason?: string;
}

export interface EvidenceJudge {
  judge(bundle: EvidenceBundle): Promise<JudgeResult>;
}

const EVIDENCE_KEY_SET = new Set<string>(EVIDENCE_BUNDLE_KEYS);

/** Reject anything that is not raw evidence. Transcripts and summaries never reach a judge. */
export function assertEvidenceIndependence(bundle: object): asserts bundle is EvidenceBundle {
  const keys = Object.keys(bundle);
  const extra = keys.filter((key) => !EVIDENCE_KEY_SET.has(key));
  if (extra.length > 0) {
    throw new Error(`Evidence bundle contains forbidden keys: ${extra.join(", ")}`);
  }
  const missing = EVIDENCE_BUNDLE_KEYS.filter((key) => !keys.includes(key));
  if (missing.length > 0) {
    throw new Error(`Evidence bundle is missing keys: ${missing.join(", ")}`);
  }
}

function stripCheckbox(text: string): string {
  return text.replace(/^(\s*(?:[-*]|\d+[.)])\s+)?\[[ xX]\]\s+/, "$1");
}

function criterionKey(line: string): { id: string; text: string } | null {
  const normalized = stripCheckbox(line);
  const marker = normalized.match(
    /^\s*(?:[-*]|\d+[.)])?\s*\*\*(AC-[A-Za-z0-9_-]+)\*\*\s*(?:[—–:.-]\s*)?(.+?)\s*$/
  );
  if (marker) {
    return { id: marker[1]!, text: marker[2]!.trim() };
  }
  const bare = normalized.match(
    /^\s*(?:[-*]|\d+[.)])?\s*(AC-[A-Za-z0-9_-]+)\s*(?:[—–:.-]\s+)(.+?)\s*$/
  );
  if (bare) {
    return { id: bare[1]!, text: bare[2]!.trim() };
  }
  return null;
}

function fallbackCriterion(line: string): string | null {
  const item = stripCheckbox(line);
  const numbered = item.match(/^\s*\d+[.)]\s+(.+?)\s*$/);
  if (numbered) {
    return numbered[1]!.trim();
  }
  const bulleted = item.match(/^\s*[-*]\s+(.+?)\s*$/);
  if (bulleted) {
    return bulleted[1]!.trim();
  }
  return null;
}

/**
 * Read `## Acceptance Criteria` from a SPEC.md. Uses explicit `AC-n` ids when
 * present; otherwise numbered or bulleted lines become `AC-1` .. `AC-n`.
 */
export function parseAcceptanceCriteria(specMarkdown: string): AcceptanceCriterion[] {
  const lines = specMarkdown.split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^##\s+Acceptance Criteria\s*$/i.test(lines[index]!.trim())) {
      start = index + 1;
      break;
    }
  }
  if (start < 0) {
    return [];
  }

  const section: string[] = [];
  let inFence = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    if (/^#{1,6}\s+/.test(line.trim())) {
      break;
    }
    section.push(line);
  }

  const identified: AcceptanceCriterion[] = [];
  for (const line of section) {
    const parsed = criterionKey(line);
    if (parsed) {
      identified.push(parsed);
    }
  }
  if (identified.length > 0) {
    return identified;
  }

  const fallback: AcceptanceCriterion[] = [];
  for (const line of section) {
    const text = fallbackCriterion(line);
    if (text) {
      fallback.push({ id: `AC-${fallback.length + 1}`, text });
    }
  }
  return fallback;
}

export interface BuildEvidenceBundleParams {
  repoRoot: string;
  runId: string;
  commitSha: string;
  baseRef: string;
  criteria: readonly AcceptanceCriterion[];
  tier1Results: readonly CommandResult[];
  tier2?: Tier2Receipt;
}

function redactedExcerpt(raw: string, label: string, maxChars: number): string {
  return truncateLoudly(redactText(raw.trim()), label, maxChars).excerpt;
}

async function gitDiff(repoRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Build the evidence allowlist from git, Tier 1 and Tier 2 outputs.
 * Diff text is redacted and loudly truncated before any model sees it.
 */
export async function buildEvidenceBundle(
  params: BuildEvidenceBundleParams
): Promise<EvidenceBundle> {
  const range = params.baseRef ? `${params.baseRef}...${params.commitSha}` : "";
  const gitDiffStatRaw = range ? await gitDiff(params.repoRoot, ["diff", "--stat", range]) : "";
  const gitDiffHunksRaw = range ? await gitDiff(params.repoRoot, ["diff", range]) : "";

  const tier1Results: EvidenceTier1Result[] = params.tier1Results.map((result) => ({
    id: result.id,
    passed: result.passed,
    exitCode: result.exitCode,
    excerpt: redactedExcerpt(
      result.excerpt,
      `tier1 log ${result.id}`,
      MAX_TIER1_EXCERPT_CHARS
    ),
  }));

  const tier2Artifacts: EvidenceTier2 | null = params.tier2
    ? {
        status: params.tier2.status,
        artifacts: params.tier2.artifacts.map((artifact) => ({
          route: artifact.route,
          kind: artifact.kind,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
        })),
        anomalies: params.tier2.anomalies.map((anomaly) => ({
          severity: anomaly.severity,
          source: anomaly.source,
          message: redactedExcerpt(
            anomaly.message,
            `tier2 anomaly ${anomaly.source}`,
            MAX_TIER2_ANOMALY_CHARS
          ),
        })),
      }
    : null;

  const bundle = {
    runId: params.runId,
    commitSha: params.commitSha,
    criteria: params.criteria.map((criterion) => ({
      id: criterion.id,
      text: criterion.text,
    })),
    gitDiffStat: redactedExcerpt(
      gitDiffStatRaw,
      `git diff --stat ${range}`,
      MAX_GIT_DIFF_STAT_CHARS
    ),
    gitDiffHunks: redactedExcerpt(
      gitDiffHunksRaw,
      `git diff ${range}`,
      MAX_GIT_DIFF_HUNKS_CHARS
    ),
    tier1Results,
    tier2Artifacts,
  };
  assertEvidenceIndependence(bundle);
  return bundle;
}

export const criterionVerdictSchema = z.object({
  criterionId: z.string().min(1),
  verdict: z.enum(["pass", "fail", "uncertain"]),
  confidence: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string()).default([]),
  rationale: z.string().optional(),
});

const chatCompletionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
      })
    )
    .min(1),
});

const JUDGE_SYSTEM_PROMPT = [
  "You are an independent evidence judge for a code change.",
  "Grade exactly ONE acceptance criterion using ONLY the supplied evidence:",
  "the git diff, Tier 1 command results (exit codes and log excerpts), and Tier 2 runtime artifacts/anomalies.",
  "The coding agent's narrative is not evidence and is not supplied.",
  "Be strict: a criterion passes only when the evidence shows it is satisfied.",
  'Reply with JSON only, no markdown: {"criterionId": string, "verdict": "pass" | "fail" | "uncertain",',
  '"confidence": number between 0 and 1, "evidenceRefs": string[], "rationale": string}.',
  'Use "uncertain" when the evidence cannot decide.',
  'evidenceRefs must cite concrete evidence, for example "gitDiffHunks", "tier1:<id>" or "tier2:<route>".',
].join("\n");

function judgeMessages(
  bundle: EvidenceBundle,
  criterion: AcceptanceCriterion
): Array<{ role: "system" | "user"; content: string }> {
  const evidence = {
    runId: bundle.runId,
    commitSha: bundle.commitSha,
    gitDiffStat: bundle.gitDiffStat,
    gitDiffHunks: bundle.gitDiffHunks,
    tier1Results: bundle.tier1Results,
    tier2Artifacts: bundle.tier2Artifacts,
  };
  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    { role: "user", content: JSON.stringify({ criterion, evidence }) },
  ];
}

export interface OpenAICompatibleJudgeOptions {
  config: Tier3Config;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/**
 * Judge backed by any OpenAI-compatible `/chat/completions` endpoint
 * (including Cloudflare Workers AI). One request per criterion.
 */
export class OpenAICompatibleJudge implements EvidenceJudge {
  private readonly config: Tier3Config;
  private readonly fetchFn: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(options: OpenAICompatibleJudgeOptions);
  constructor(config: Tier3Config, fetchFn?: typeof fetch);
  constructor(options: OpenAICompatibleJudgeOptions | Tier3Config, fetchFn?: typeof fetch) {
    const resolved: OpenAICompatibleJudgeOptions =
      "config" in options
        ? options
        : { config: options, ...(fetchFn ? { fetch: fetchFn } : {}) };
    this.config = tier3ConfigSchema.parse(resolved.config);
    this.fetchFn = resolved.fetch ?? fetch;
    this.env = resolved.env ?? process.env;
    this.now = resolved.now ?? Date.now;
  }

  async judge(bundle: EvidenceBundle): Promise<JudgeResult> {
    const startedAt = this.now();
    const baseUrl = this.config.baseUrl;
    const model = this.config.model;
    const apiKey = this.env[this.config.apiKeyEnv]?.trim();
    const base = {
      mode: this.config.mode,
      model: model ?? "",
      latencyMs: 0,
      estimatedCostUsd: 0,
    };

    const missing = [
      !baseUrl ? "verification.tier3.baseUrl" : null,
      !model ? "verification.tier3.model" : null,
      !apiKey ? `env ${this.config.apiKeyEnv}` : null,
    ].filter((value): value is string => value !== null);
    if (!baseUrl || !model || !apiKey) {
      return {
        ...base,
        overallVerdict: "skipped",
        verdicts: [],
        reason: `Tier 3 judge skipped: missing ${missing.join(", ")}`,
      };
    }

    if (bundle.criteria.length === 0) {
      return {
        ...base,
        overallVerdict: "skipped",
        verdicts: [],
        reason: "Tier 3 judge skipped: evidence bundle has no acceptance criteria",
      };
    }

    let requestCount = 0;
    const grade = async (
      criterion: AcceptanceCriterion,
      gradeModel: string
    ): Promise<CriterionVerdict> => {
      requestCount += 1;
      return this.requestVerdict(bundle, criterion, baseUrl, gradeModel, apiKey);
    };

    const verdicts = await Promise.all(
      bundle.criteria.map(async (criterion) => {
        let verdict = await grade(criterion, model);
        if (this.needsRegrade(verdict) && this.config.fallbackModel) {
          verdict = await grade(criterion, this.config.fallbackModel);
        }
        return verdict;
      })
    );

    const minConfidence = this.config.minConfidence;
    const confident = (verdict: CriterionVerdict): boolean =>
      verdict.verdict !== "uncertain" && verdict.confidence >= minConfidence;
    const failing = verdicts.some(
      (verdict) => verdict.verdict === "fail" && confident(verdict)
    );
    const allPassing = verdicts.every(
      (verdict) => verdict.verdict === "pass" && confident(verdict)
    );
    const overallVerdict: JudgeResult["overallVerdict"] = failing
      ? "fail"
      : allPassing
        ? "pass"
        : "escalate";
    const lowConfidence = verdicts
      .filter((verdict) => !confident(verdict))
      .map((verdict) => verdict.criterionId);

    return {
      ...base,
      overallVerdict,
      verdicts,
      latencyMs: Math.max(0, this.now() - startedAt),
      estimatedCostUsd: requestCount * this.config.costPerCallUsd,
      ...(overallVerdict === "escalate" && lowConfidence.length > 0
        ? {
            reason: `Uncertain or low-confidence verdicts: ${lowConfidence.join(", ")}`,
          }
        : {}),
    };
  }

  private needsRegrade(verdict: CriterionVerdict): boolean {
    return (
      verdict.verdict === "uncertain" ||
      verdict.confidence < this.config.minConfidence
    );
  }

  private async requestVerdict(
    bundle: EvidenceBundle,
    criterion: AcceptanceCriterion,
    baseUrl: string,
    model: string,
    apiKey: string
  ): Promise<CriterionVerdict> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`judge request timed out after ${this.config.timeoutMs}ms`));
        controller.abort();
      }, this.config.timeoutMs);
    });

    try {
      const response = await Promise.race([
        this.fetchFn(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: judgeMessages(bundle, criterion),
          }),
          signal: controller.signal,
        }),
        timeout,
      ]);

      if (!response.ok) {
        throw new Error(`judge endpoint returned HTTP ${response.status}`);
      }
      const payload: unknown = await Promise.race([response.json(), timeout]);
      const completion = chatCompletionSchema.safeParse(payload);
      if (!completion.success) {
        throw new Error("judge response is missing choices[0].message.content");
      }

      let parsedContent: unknown;
      try {
        parsedContent = JSON.parse(completion.data.choices[0]!.message.content);
      } catch {
        throw new Error("judge response content is not valid JSON");
      }
      const parsed = criterionVerdictSchema.safeParse(parsedContent);
      if (!parsed.success) {
        throw new Error(
          `judge verdict failed validation: ${parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
            .join("; ")}`
        );
      }

      return {
        criterionId: criterion.id,
        verdict: parsed.data.verdict,
        confidence: parsed.data.confidence,
        evidenceRefs: parsed.data.evidenceRefs.map((ref) =>
          redactedExcerpt(ref, "judge evidence ref", MAX_EVIDENCE_REF_CHARS)
        ),
        ...(parsed.data.rationale !== undefined
          ? {
              rationale: redactedExcerpt(
                parsed.data.rationale,
                "judge rationale",
                MAX_RATIONALE_CHARS
              ),
            }
          : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        criterionId: criterion.id,
        verdict: "uncertain",
        confidence: 0,
        evidenceRefs: [],
        rationale: redactedExcerpt(message, "judge error", MAX_RATIONALE_CHARS),
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}

/** Minimum confidence across criteria, or null when the judge returned no verdicts. */
export function minimumConfidence(verdicts: readonly CriterionVerdict[]): number | null {
  if (verdicts.length === 0) {
    return null;
  }
  return Math.min(...verdicts.map((verdict) => verdict.confidence));
}

/**
 * Hard gate: Tier 3 can never turn a failing Tier 1 into a pass.
 * Only a gated `pass` keeps an already-passing Tier 1 result passing.
 */
export function combineWithTier1(tier1Passed: boolean, judge: JudgeResult): boolean {
  return tier1Passed && judge.overallVerdict === "pass";
}

export const judgeEvalRecordSchema = z.object({
  timestamp: z.string().min(1),
  runId: z.string().min(1),
  commitSha: z.string().min(1),
  mode: z.enum(["shadow", "gated"]),
  model: z.string(),
  judgeVerdict: z.enum(["pass", "fail", "escalate", "skipped"]),
  confidence: z.number().min(0).max(1).nullable(),
  latencyMs: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  tier1Outcome: z.enum(["pass", "fail"]),
  ciOutcome: z.enum(["pass", "fail"]).nullable(),
  humanPrOutcome: z.enum(["pass", "fail"]).nullable(),
});

export type JudgeEvalRecord = z.infer<typeof judgeEvalRecordSchema>;

/** Resolve an eval-log path and reject anything that escapes the repository root. */
export function resolveEvalLogPath(repoRoot: string, evalLogPath: string): string {
  const root = resolve(repoRoot);
  const target = resolve(root, evalLogPath);
  const relativePath = relative(root, target);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      `evalLogPath must resolve inside the repository root: ${JSON.stringify(evalLogPath)}`
    );
  }
  return target;
}

/** Append one shadow-mode calibration record as JSONL. */
export async function appendJudgeEval(
  repoRoot: string,
  evalLogPath: string,
  record: JudgeEvalRecord
): Promise<string> {
  const parsed = judgeEvalRecordSchema.parse(record);
  const target = resolveEvalLogPath(repoRoot, evalLogPath);
  await mkdir(dirname(target), { recursive: true });
  await appendFile(target, `${redactSecrets(JSON.stringify(parsed))}\n`, "utf8");
  return target;
}

export type JudgeLabelField = "ciOutcome" | "humanPrOutcome";
export type JudgeOutcome = "pass" | "fail";

export interface LabelJudgeEvalsParams {
  runId: string;
  /** Prefer records for this commit. Falls back to the newest record for the run. */
  commitSha?: string;
  field: JudgeLabelField;
  outcome: JudgeOutcome;
}

/**
 * Rewrite the Tier 3 eval log atomically, labeling records for one run.
 * Without `commitSha` every record for the run is labeled. With it, only
 * matching records are labeled; when none match, the newest run record is.
 * Malformed lines and records for other runs are preserved byte-for-byte.
 */
export async function labelJudgeEvals(
  repoRoot: string,
  evalLogPath: string,
  params: LabelJudgeEvalsParams
): Promise<number> {
  const target = resolveEvalLogPath(repoRoot, evalLogPath);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  const lines = raw.split("\n");
  const records: Array<JudgeEvalRecord | null> = lines.map((line) => {
    if (line.trim().length === 0) {
      return null;
    }
    try {
      const parsed = judgeEvalRecordSchema.safeParse(JSON.parse(line));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  });

  let shaMatched = false;
  let newestRunIndex = -1;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.runId !== params.runId) {
      continue;
    }
    newestRunIndex = index;
    if (params.commitSha !== undefined && record.commitSha === params.commitSha) {
      shaMatched = true;
    }
  }

  let labeled = 0;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.runId !== params.runId) {
      continue;
    }
    const targetRecord =
      params.commitSha === undefined
        ? true
        : shaMatched
          ? record.commitSha === params.commitSha
          : index === newestRunIndex;
    if (!targetRecord) {
      continue;
    }
    const updated: JudgeEvalRecord = { ...record };
    updated[params.field] = params.outcome;
    records[index] = updated;
    lines[index] = JSON.stringify(updated);
    labeled += 1;
  }

  if (labeled === 0) {
    return 0;
  }
  await writeFileAtomic(target, lines.join("\n"));
  return labeled;
}
