import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tier3ConfigSchema, type Tier3Config } from "../src/adapters/detector.js";
import { verifyAction } from "../src/actions/verify.js";
import { readReceipt, type Tier2Receipt } from "../src/state/store.js";
import {
  appendJudgeEval,
  assertEvidenceIndependence,
  buildEvidenceBundle,
  combineWithTier1,
  EVIDENCE_BUNDLE_KEYS,
  labelJudgeEvals,
  OpenAICompatibleJudge,
  parseAcceptanceCriteria,
  type AcceptanceCriterion,
  type EvidenceBundle,
  type JudgeEvalRecord,
  type JudgeResult,
} from "../src/verify/judge.js";
import type { CommandResult } from "../src/verify/tier1.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: {
    model: string;
    temperature: number;
    response_format: { type: string };
    messages: Array<{ role: string; content: string }>;
  };
}

type JudgeReply = Record<string, unknown> | string;

function makeFetch(handler: (body: CapturedRequest["body"], call: number) => JudgeReply) {
  const requests: CapturedRequest[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest["body"];
    requests.push({ url: String(url), init: init ?? {}, body });
    const reply = handler(body, requests.length);
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, requests };
}

function makeJudge(
  fetchFn: typeof fetch,
  overrides: Partial<Tier3Config> = {},
  env: NodeJS.ProcessEnv = { LOOPSYNC_JUDGE_API_KEY: "test-key" }
): OpenAICompatibleJudge {
  const config = tier3ConfigSchema.parse({
    enabled: true,
    baseUrl: "https://judge.test/v1",
    model: "judge-small",
    ...overrides,
  });
  return new OpenAICompatibleJudge({ config, fetch: fetchFn, env });
}

function makeBundle(criteria: AcceptanceCriterion[] = [{ id: "AC-1", text: "Works" }]): EvidenceBundle {
  return {
    runId: "run-1",
    commitSha: "sha-1",
    criteria,
    gitDiffStat: " a.txt | 1 +",
    gitDiffHunks: "+done",
    tier1Results: [{ id: "test", passed: true, exitCode: 0, excerpt: "ok" }],
    tier2Artifacts: null,
  };
}

function criterionFrom(body: CapturedRequest["body"]): AcceptanceCriterion {
  const user = body.messages.find((message) => message.role === "user");
  const payload = JSON.parse(user!.content) as { criterion: AcceptanceCriterion };
  return payload.criterion;
}

function makeCommandResult(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    id: "test",
    cmd: "npm test",
    exitCode: 0,
    passed: true,
    durationMs: 10,
    truncated: false,
    excerpt: "ok",
    fullLogPath: "/tmp/log",
    passedWithBaseline: false,
    ...overrides,
  };
}

function makeTier2(): Tier2Receipt {
  return {
    status: "passed",
    readyUrl: "http://127.0.0.1:3210/",
    durationMs: 20,
    artifacts: [
      { route: "/", kind: "screenshot", path: "/tmp/shot.png", sha256: "abc123", bytes: 10 },
    ],
    anomalies: [{ severity: "warning", source: "console", message: "boom" }],
  };
}

function makeEvalRecord(overrides: Partial<JudgeEvalRecord> = {}): JudgeEvalRecord {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    runId: "run-1",
    commitSha: "sha-1",
    mode: "shadow",
    model: "judge-small",
    judgeVerdict: "pass",
    confidence: 0.9,
    latencyMs: 100,
    estimatedCostUsd: 0.001,
    tier1Outcome: "pass",
    ciOutcome: null,
    humanPrOutcome: null,
    ...overrides,
  };
}

describe("judge acceptance criteria", () => {
  it("parses AC ids from the start-generated SPEC.md format", () => {
    const spec = [
      "# Add thing",
      "",
      "## Context",
      "",
      "1. **AC-9** — not in the criteria section",
      "",
      "## Acceptance Criteria",
      "",
      "1. **AC-1** — First criterion",
      "2. **AC-2** — Second criterion",
      "",
      "## Notes",
      "",
      "- Not a criterion",
    ].join("\n");
    expect(parseAcceptanceCriteria(spec)).toEqual([
      { id: "AC-1", text: "First criterion" },
      { id: "AC-2", text: "Second criterion" },
    ]);
  });

  it("falls back to numbered and bulleted items as AC-1..AC-n", () => {
    const spec = [
      "## Acceptance Criteria",
      "",
      "- First thing",
      "- [ ] Second thing",
      "1. Third thing",
    ].join("\n");
    expect(parseAcceptanceCriteria(spec)).toEqual([
      { id: "AC-1", text: "First thing" },
      { id: "AC-2", text: "Second thing" },
      { id: "AC-3", text: "Third thing" },
    ]);
  });

  it("returns no criteria when the section is absent", () => {
    expect(parseAcceptanceCriteria("# Title\n\n## Context\n\n- thing\n")).toEqual([]);
  });
});

describe("evidence bundle", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-judge-");
    await initRepo(dir);
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("builds exactly the seven evidence keys from git and tier results", async () => {
    await writeFixture(dir, "a.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    await writeFixture(
      dir,
      "a.txt",
      "changed\nconst token = \"sk-1234567890abcdefghijklmnop\";\n"
    );
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "change");
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    const bundle = await buildEvidenceBundle({
      repoRoot: dir,
      runId: "run-1",
      commitSha: headSha,
      baseRef: baseSha,
      criteria: [{ id: "AC-1", text: "Changes a.txt" }],
      tier1Results: [makeCommandResult()],
      tier2: makeTier2(),
    });

    expect(Object.keys(bundle)).toEqual([...EVIDENCE_BUNDLE_KEYS]);
    expect(bundle.gitDiffStat).toContain("a.txt");
    expect(bundle.gitDiffHunks).toContain("+changed");
    expect(bundle.gitDiffHunks).not.toContain("1234567890abcdefghijklmnop");
    expect(bundle.gitDiffHunks).toContain("[REDACTED:openai-key]");
    expect(bundle.tier1Results).toEqual([
      { id: "test", passed: true, exitCode: 0, excerpt: "ok" },
    ]);
    expect(bundle.tier2Artifacts).toEqual({
      status: "passed",
      artifacts: [{ route: "/", kind: "screenshot", sha256: "abc123", bytes: 10 }],
      anomalies: [{ severity: "warning", source: "console", message: "boom" }],
    });
  });

  it("truncates large diffs with a loud banner", async () => {
    await writeFixture(dir, "big.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    const lines = Array.from({ length: 600 }, (_value, index) =>
      `line-${index.toString().padStart(3, "0")}-012345678901234567890123456789`
    );
    await writeFixture(dir, "big.txt", `${lines.join("\n")}\n`);
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "big change");
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    const bundle = await buildEvidenceBundle({
      repoRoot: dir,
      runId: "run-1",
      commitSha: headSha,
      baseRef: baseSha,
      criteria: [],
      tier1Results: [],
    });
    expect(bundle.gitDiffHunks).toContain("[... TRUNCATED");
    expect(bundle.gitDiffHunks.length).toBeLessThan(13000);
  });

  it("rejects extra keys such as transcripts", () => {
    const bundle = { ...makeBundle(), transcript: "the agent said it passed" };
    expect(() => assertEvidenceIndependence(bundle)).toThrow(/forbidden keys: transcript/);
    expect(() =>
      assertEvidenceIndependence({ runId: "run-1", commitSha: "sha" })
    ).toThrow(/missing keys/);
  });
});

describe("OpenAI-compatible judge", () => {
  it("grades each criterion in its own request and passes when all are confident", async () => {
    const { fn, requests } = makeFetch((body) => ({
      criterionId: criterionFrom(body).id,
      verdict: "pass",
      confidence: 0.95,
      evidenceRefs: ["gitDiffHunks"],
    }));
    const judge = makeJudge(fn);

    const result = await judge.judge(
      makeBundle([
        { id: "AC-1", text: "First" },
        { id: "AC-2", text: "Second" },
      ])
    );

    expect(result.overallVerdict).toBe("pass");
    expect(result.mode).toBe("shadow");
    expect(result.model).toBe("judge-small");
    expect(result.verdicts.map((verdict) => verdict.criterionId)).toEqual(["AC-1", "AC-2"]);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe("https://judge.test/v1/chat/completions");
    expect((requests[0]!.init.headers as Record<string, string>).authorization).toBe(
      "Bearer test-key"
    );
    expect(requests[0]!.body.temperature).toBe(0);
    expect(requests[0]!.body.response_format).toEqual({ type: "json_object" });
  });

  it("fails when a confident verdict fails", async () => {
    const { fn } = makeFetch((body) => ({
      criterionId: criterionFrom(body).id,
      verdict: "fail",
      confidence: 0.9,
      evidenceRefs: ["tier1:test"],
      rationale: "check failed",
    }));
    const result = await makeJudge(fn).judge(makeBundle());
    expect(result.overallVerdict).toBe("fail");
    expect(result.verdicts[0]!.verdict).toBe("fail");
  });

  it("re-grades low confidence with the fallback model", async () => {
    const { fn, requests } = makeFetch((body) => ({
      criterionId: criterionFrom(body).id,
      verdict: "pass",
      confidence: body.model === "judge-small" ? 0.4 : 0.95,
      evidenceRefs: [],
    }));
    const result = await makeJudge(fn, {
      fallbackModel: "judge-frontier",
      costPerCallUsd: 0.001,
    }).judge(makeBundle());

    expect(result.overallVerdict).toBe("pass");
    expect(result.verdicts[0]!.confidence).toBe(0.95);
    expect(requests.map((request) => request.body.model)).toEqual([
      "judge-small",
      "judge-frontier",
    ]);
    expect(result.estimatedCostUsd).toBeCloseTo(0.002);
  });

  it("escalates when low confidence has no fallback", async () => {
    const { fn } = makeFetch((body) => ({
      criterionId: criterionFrom(body).id,
      verdict: "pass",
      confidence: 0.4,
      evidenceRefs: [],
    }));
    const result = await makeJudge(fn).judge(makeBundle());
    expect(result.overallVerdict).toBe("escalate");
    expect(result.reason).toMatch(/low-confidence/);
  });

  it("returns uncertain and escalates on malformed JSON", async () => {
    const { fn } = makeFetch(() => "this is not json");
    const result = await makeJudge(fn).judge(makeBundle());
    expect(result.overallVerdict).toBe("escalate");
    expect(result.verdicts[0]).toMatchObject({ verdict: "uncertain", confidence: 0 });
    expect(result.verdicts[0]!.rationale).toMatch(/not valid JSON/);
  });

  it("returns uncertain when the request times out", async () => {
    const fetchFn = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const result = await makeJudge(fetchFn, { timeoutMs: 10 }).judge(makeBundle());
    expect(result.overallVerdict).toBe("escalate");
    expect(result.verdicts[0]!.verdict).toBe("uncertain");
    expect(result.verdicts[0]!.rationale).toMatch(/timed out/);
  });

  it("skips when the API key is missing and never calls fetch", async () => {
    const { fn, requests } = makeFetch(() => {
      throw new Error("fetch must not run");
    });
    const result = await makeJudge(fn, {}, {}).judge(makeBundle());
    expect(result.overallVerdict).toBe("skipped");
    expect(result.reason).toMatch(/LOOPSYNC_JUDGE_API_KEY/);
    expect(requests).toHaveLength(0);
  });

  it("redacts API keys from error rationales", async () => {
    const apiKey = "sk-1234567890abcdefghijklmnop";
    const fetchFn = (async () => {
      throw new Error(`upstream rejected ${apiKey}`);
    }) as unknown as typeof fetch;
    const result = await makeJudge(fetchFn, {}, { LOOPSYNC_JUDGE_API_KEY: apiKey }).judge(
      makeBundle()
    );
    expect(result.verdicts[0]!.rationale).not.toContain(apiKey);
    expect(result.verdicts[0]!.rationale).toContain("[REDACTED:openai-key]");
  });
});

describe("Tier 1 combination", () => {
  const base: JudgeResult = {
    overallVerdict: "pass",
    mode: "gated",
    model: "judge-small",
    verdicts: [],
    latencyMs: 0,
    estimatedCostUsd: 0,
  };

  it("never turns a failing Tier 1 into a pass", () => {
    expect(combineWithTier1(false, base)).toBe(false);
    expect(combineWithTier1(true, base)).toBe(true);
  });

  it("fails when Tier 3 is not a confident pass", () => {
    for (const overallVerdict of ["fail", "escalate", "skipped"] as const) {
      expect(combineWithTier1(true, { ...base, overallVerdict })).toBe(false);
    }
  });
});

describe("judge eval log", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-judge-log-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("appends one JSONL record per verification", async () => {
    await appendJudgeEval(dir, ".loopsync/judge-eval.jsonl", makeEvalRecord());
    await appendJudgeEval(
      dir,
      ".loopsync/judge-eval.jsonl",
      makeEvalRecord({ judgeVerdict: "escalate", confidence: null })
    );

    const lines = (await readFile(join(dir, ".loopsync/judge-eval.jsonl"), "utf8"))
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      runId: "run-1",
      judgeVerdict: "pass",
      confidence: 0.9,
      tier1Outcome: "pass",
      ciOutcome: null,
      humanPrOutcome: null,
    });
    expect(JSON.parse(lines[1]!)).toMatchObject({
      judgeVerdict: "escalate",
      confidence: null,
    });
  });

  it("rejects eval log paths that escape the repository root", async () => {
    await expect(
      appendJudgeEval(dir, "../escape.jsonl", makeEvalRecord())
    ).rejects.toThrow(/inside the repository root/);
    await expect(
      appendJudgeEval(dir, "/tmp/elsewhere/judge.jsonl", makeEvalRecord())
    ).rejects.toThrow(/inside the repository root/);
  });

  it("labels matching records, keeps malformed lines, and leaves other runs alone", async () => {
    const evalLog = ".loopsync/judge-eval.jsonl";
    const records = [
      makeEvalRecord({ commitSha: "sha-a" }),
      makeEvalRecord({ commitSha: "sha-b" }),
      makeEvalRecord({ commitSha: "sha-a", judgeVerdict: "fail" }),
    ];
    await writeFixture(
      dir,
      evalLog,
      [
        ...records.map((record) => JSON.stringify(record)),
        "not json",
        JSON.stringify(makeEvalRecord({ runId: "other-run" })),
      ].join("\n") + "\n"
    );

    const labeled = await labelJudgeEvals(dir, evalLog, {
      runId: "run-1",
      commitSha: "sha-a",
      field: "humanPrOutcome",
      outcome: "pass",
    });

    expect(labeled).toBe(2);
    const lines = (await readFile(join(dir, evalLog), "utf8")).split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      commitSha: "sha-a",
      humanPrOutcome: "pass",
      ciOutcome: null,
    });
    expect(JSON.parse(lines[1]!)).toMatchObject({
      commitSha: "sha-b",
      humanPrOutcome: null,
    });
    expect(JSON.parse(lines[2]!)).toMatchObject({
      commitSha: "sha-a",
      humanPrOutcome: "pass",
      judgeVerdict: "fail",
    });
    expect(lines[3]).toBe("not json");
    expect(JSON.parse(lines[4]!).humanPrOutcome).toBeNull();
  });

  it("falls back to the newest run record when no commit matches", async () => {
    const evalLog = ".loopsync/judge-eval.jsonl";
    await writeFixture(
      dir,
      evalLog,
      [
        JSON.stringify(makeEvalRecord({ commitSha: "older" })),
        JSON.stringify(makeEvalRecord({ commitSha: "newest" })),
      ].join("\n") + "\n"
    );

    const labeled = await labelJudgeEvals(dir, evalLog, {
      runId: "run-1",
      commitSha: "missing",
      field: "ciOutcome",
      outcome: "fail",
    });

    expect(labeled).toBe(1);
    const lines = (await readFile(join(dir, evalLog), "utf8")).split("\n");
    expect(JSON.parse(lines[0]!).ciOutcome).toBeNull();
    expect(JSON.parse(lines[1]!).ciOutcome).toBe("fail");
  });

  it("returns zero when the eval log does not exist", async () => {
    expect(
      await labelJudgeEvals(dir, ".loopsync/missing.jsonl", {
        runId: "run-1",
        field: "humanPrOutcome",
        outcome: "pass",
      })
    ).toBe(0);
  });
});

describe("verify Tier 3 wiring", () => {
  let dir: string;
  let baseSha: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-judge-verify-");
    await initRepo(dir);
    await writeFixture(dir, "a.txt", "base\n");
    await git(dir, ["add", "-A"]);
    await gitCommit(dir, "base");
    baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  async function writeConfig(mode: "shadow" | "gated", apiKeyEnv: string): Promise<void> {
    await writeFixture(
      dir,
      "loopsync.json",
      JSON.stringify({
        verification: {
          tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }],
          tier3: {
            enabled: true,
            mode,
            baseUrl: "https://judge.test/v1",
            model: "judge-small",
            apiKeyEnv,
            timeoutMs: 50,
          },
        },
      })
    );
  }

  async function writeSpec(): Promise<void> {
    await writeFixture(
      dir,
      ".loopsync/runs/adhoc/SPEC.md",
      "## Acceptance Criteria\n\n1. **AC-1** — It works\n"
    );
  }

  it("keeps a passing receipt in shadow mode when the judge is skipped", async () => {
    await writeConfig("shadow", "LOOPSYNC_TEST_JUDGE_KEY_ABSENT");
    await writeSpec();

    const result = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(true);
    expect(result.tier3?.overallVerdict).toBe("skipped");
    expect(result.tier3?.reason).toMatch(/LOOPSYNC_TEST_JUDGE_KEY_ABSENT/);

    const receipt = await readReceipt(dir, "adhoc", result.sha);
    expect(receipt?.passed).toBe(true);
    expect(receipt?.tier3?.overallVerdict).toBe("skipped");
  });

  it("fails a gated receipt when the judge is skipped", async () => {
    await writeConfig("gated", "LOOPSYNC_TEST_JUDGE_KEY_ABSENT");
    await writeSpec();

    const result = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(false);
    expect(result.tier3?.overallVerdict).toBe("skipped");
    expect(result.tier3?.reason).toMatch(/Gated Tier 3 verdict is skipped/);

    const receipt = await readReceipt(dir, "adhoc", result.sha);
    expect(receipt?.passed).toBe(false);
  });

  it("skips with a reason when no SPEC.md exists and logs the eval record", async () => {
    await writeConfig("shadow", "LOOPSYNC_TEST_JUDGE_KEY_ABSENT");

    const result = await verifyAction.handler({ baseSha, skipDrift: true }, { repoRoot: dir });
    expect(result.passed).toBe(true);
    expect(result.tier3?.reason).toMatch(/No SPEC\.md/);

    const log = (await readFile(join(dir, ".loopsync/judge-eval.jsonl"), "utf8"))
      .trim()
      .split("\n");
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toMatchObject({
      runId: "adhoc",
      judgeVerdict: "skipped",
      confidence: null,
      tier1Outcome: "pass",
    });
  });
});
