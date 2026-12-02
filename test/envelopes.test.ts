import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_RENDER_CHARS,
  MAX_FAILURE_LINES,
  MAX_FAILURE_LINE_CHARS,
  extractFailureLines,
  failureEnvelopeSchema,
  failureEnvelopesFromReceipt,
  parseWorkerReport,
  renderFailureEnvelopes,
  workerReportSchema,
} from "../src/engine/envelopes.js";
import { receiptSchema, type VerificationReceipt } from "../src/state/store.js";
import { redactSecrets } from "../src/guards/circuit-breaker.js";

const VALID_REPORT = {
  status: "done" as const,
  summary: "Implemented the envelopes module.",
  changedFiles: ["src/engine/envelopes.ts", "test/envelopes.test.ts"],
  notes: "Tests pass.",
};

function makeReceipt(options: {
  tier1?: unknown[];
  guard?: unknown;
  drift?: unknown;
  passed?: boolean;
}): VerificationReceipt {
  return receiptSchema.parse({
    sha: "abc1234",
    passed: options.passed ?? false,
    drift: options.drift ?? { status: "clean" },
    tier1: options.tier1 ?? [],
    ...(options.guard !== undefined ? { guard: options.guard } : {}),
  });
}

function tier1Check(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "typecheck",
    cmd: "npm run typecheck",
    exitCode: 2,
    passed: false,
    durationMs: 1234,
    excerpt: "> tsc --noEmit\nsrc/a.ts(1,2): error TS1005: ';' expected.",
    fullLogPath: "/logs/typecheck.log",
    failureHash: "hash123",
    ...overrides,
  };
}

describe("workerReportSchema", () => {
  it("accepts a complete report", () => {
    const parsed = workerReportSchema.safeParse(VALID_REPORT);
    expect(parsed.success).toBe(true);
  });

  it("accepts a report without notes", () => {
    const { notes: _notes, ...report } = VALID_REPORT;
    expect(workerReportSchema.safeParse(report).success).toBe(true);
  });

  it("rejects an over-length summary and notes", () => {
    expect(
      workerReportSchema.safeParse({ ...VALID_REPORT, summary: "x".repeat(501) }).success
    ).toBe(false);
    expect(
      workerReportSchema.safeParse({ ...VALID_REPORT, notes: "x".repeat(1001) }).success
    ).toBe(false);
  });

  it("rejects an unknown status", () => {
    expect(workerReportSchema.safeParse({ ...VALID_REPORT, status: "finished" }).success).toBe(
      false
    );
  });
});

describe("parseWorkerReport", () => {
  it("parses a valid report from a fenced json block", () => {
    const stdout = [
      "I finished the task.",
      "",
      "```json",
      JSON.stringify(VALID_REPORT, null, 2),
      "```",
      "",
    ].join("\n");

    const result = parseWorkerReport(stdout);

    expect(result.valid).toBe(true);
    expect(result.report).toEqual(VALID_REPORT);
    expect(result.error).toBeUndefined();
  });

  it("returns invalid when the worker sent no report", () => {
    const result = parseWorkerReport("All checks pass. I changed two files.");

    expect(result.valid).toBe(false);
    expect(result.report).toBeUndefined();
    expect(result.error).toContain("not found");
  });

  it("returns invalid for malformed JSON without throwing", () => {
    const stdout = '```json\n{"status": "done", oops}\n```';

    let result: ReturnType<typeof parseWorkerReport> | undefined;
    expect(() => {
      result = parseWorkerReport(stdout);
    }).not.toThrow();

    expect(result?.valid).toBe(false);
    expect(result?.report).toBeUndefined();
    expect(result?.error).toContain("malformed");
  });

  it("uses the last of several fenced json blocks", () => {
    const first = JSON.stringify({ ...VALID_REPORT, status: "partial" });
    const second = JSON.stringify({
      ...VALID_REPORT,
      status: "blocked",
      summary: "Need a decision.",
    });
    const stdout = [`\`\`\`json\n${first}\n\`\`\``, "working...", `\`\`\`json\n${second}\n\`\`\``].join(
      "\n"
    );

    const result = parseWorkerReport(stdout);

    expect(result.valid).toBe(true);
    expect(result.report?.status).toBe("blocked");
    expect(result.report?.summary).toBe("Need a decision.");
  });

  it("returns invalid for an over-length summary", () => {
    const stdout = ["```json", JSON.stringify({ ...VALID_REPORT, summary: "x".repeat(501) }), "```"]
      .join("\n");

    const result = parseWorkerReport(stdout);

    expect(result.valid).toBe(false);
    expect(result.error).toContain("summary");
  });

  it("falls back to the last balanced top-level JSON object", () => {
    const first = JSON.stringify({ ...VALID_REPORT, summary: "first" });
    const second = JSON.stringify({
      ...VALID_REPORT,
      summary: "Handles {braces} and \"quotes\" inside strings.",
    });
    const stdout = `First try ${first} then final ${second}`;

    const result = parseWorkerReport(stdout);

    expect(result.valid).toBe(true);
    expect(result.report?.summary).toContain("{braces}");
  });

  it("never throws on unbalanced or empty input", () => {
    for (const stdout of ["", "   \n", '{"status": "done", "summary": "unterminated', "}{"]) {
      const result = parseWorkerReport(stdout);
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    }
  });
});

describe("extractFailureLines", () => {
  it("keeps matching lines, dedupes, and preserves order", () => {
    const excerpt = [
      "starting tests",
      "FAIL src/a.test.ts > adds numbers",
      "  (unrelated context)",
      "expected 1 to equal 2",
      "FAIL src/a.test.ts > adds numbers",
      "AssertionError: values differ",
      "Exception in worker thread",
      "all done",
    ].join("\n");

    expect(extractFailureLines(excerpt)).toEqual([
      "FAIL src/a.test.ts > adds numbers",
      "expected 1 to equal 2",
      "AssertionError: values differ",
      "Exception in worker thread",
    ]);
  });

  it("caps matching lines at 20", () => {
    const excerpt = Array.from({ length: 25 }, (_value, index) => `error number ${index}`).join(
      "\n"
    );

    const lines = extractFailureLines(excerpt);

    expect(lines).toHaveLength(MAX_FAILURE_LINES);
    expect(lines[0]).toBe("error number 0");
    expect(lines[19]).toBe("error number 19");
  });

  it("truncates each line to 300 characters", () => {
    const longLine = `error ${"x".repeat(400)}`;

    const lines = extractFailureLines(longLine);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveLength(MAX_FAILURE_LINE_CHARS);
  });

  it("falls back to the last 10 non-empty lines when nothing matches", () => {
    const excerpt = Array.from({ length: 15 }, (_value, index) => `line ${index}`)
      .flatMap((line) => [line, "   "])
      .join("\n");

    expect(extractFailureLines(excerpt)).toEqual([
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10",
      "line 11",
      "line 12",
      "line 13",
      "line 14",
    ]);
  });
});

describe("failureEnvelopesFromReceipt", () => {
  it("builds a tier1 envelope for a failed check and skips passed checks", () => {
    const receipt = makeReceipt({
      tier1: [
        tier1Check({
          id: "lint",
          cmd: "npm run lint",
          exitCode: 0,
          passed: true,
          excerpt: "PASSED OUTPUT MUST NOT APPEAR",
          failureHash: undefined,
        }),
        tier1Check(),
      ],
    });

    const envelopes = failureEnvelopesFromReceipt(receipt);

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toEqual({
      source: "tier1",
      checkId: "typecheck",
      command: "npm run typecheck",
      exitCode: 2,
      failureHash: "hash123",
      failures: ["src/a.ts(1,2): error TS1005: ';' expected."],
      fullLogPath: "/logs/typecheck.log",
    });
    expect(JSON.stringify(envelopes)).not.toContain("PASSED OUTPUT MUST NOT APPEAR");
    expect(failureEnvelopeSchema.safeParse(envelopes[0]).success).toBe(true);
  });

  it("adds guard and drift envelopes with capped failure items", () => {
    const receipt = makeReceipt({
      tier1: [tier1Check()],
      guard: {
        ok: false,
        violations: Array.from({ length: 25 }, (_value, index) => `violation ${index}`),
      },
      drift: { status: "conflicted", conflictedFiles: ["src/a.ts", "src/b.ts"] },
    });

    const envelopes = failureEnvelopesFromReceipt(receipt);

    expect(envelopes.map((envelope) => envelope.source)).toEqual(["tier1", "guard", "drift"]);
    const guard = envelopes[1];
    expect(guard.failures).toHaveLength(MAX_FAILURE_LINES);
    expect(guard.failures[0]).toBe("violation 0");
    expect(envelopes[2].failures).toEqual(["src/a.ts", "src/b.ts"]);
    for (const envelope of envelopes) {
      expect(failureEnvelopeSchema.safeParse(envelope).success).toBe(true);
    }
  });

  it("returns no envelopes when every check passed and nothing drifted", () => {
    const receipt = makeReceipt({
      passed: true,
      tier1: [tier1Check({ passed: true, exitCode: 0, excerpt: "ok" })],
      guard: { ok: true },
      drift: { status: "clean" },
    });

    expect(failureEnvelopesFromReceipt(receipt)).toEqual([]);
  });
});

describe("failure line redaction", () => {
  it("redacts before capping so a grown line still passes the envelope schema", () => {
    // Each token is 17 chars and becomes a 24-char marker: 15 tokens keep the
    // raw line under 300 chars but push the redacted line past the cap.
    const secret = `sk-ant-${"A".repeat(10)}`;
    const line = `error ${Array.from({ length: 15 }, () => secret).join(" ")}`;
    expect(line.length).toBeLessThan(MAX_FAILURE_LINE_CHARS);
    expect(redactSecrets(line).length).toBeGreaterThan(MAX_FAILURE_LINE_CHARS);

    const receipt = makeReceipt({ tier1: [tier1Check({ excerpt: line })] });
    const envelopes = failureEnvelopesFromReceipt(receipt);

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].failures.length).toBeGreaterThan(0);
    for (const failure of envelopes[0].failures) {
      expect(failure.length).toBeLessThanOrEqual(MAX_FAILURE_LINE_CHARS);
      expect(failure).toContain("[REDACTED");
      expect(failure).not.toContain(secret);
    }
    expect(failureEnvelopeSchema.safeParse(envelopes[0]).success).toBe(true);
    expect(JSON.stringify(envelopes)).not.toContain("sk-ant-");
  });
});

describe("renderFailureEnvelopes", () => {
  it("renders the check identity, metadata, failure lines, and log path", () => {
    const receipt = makeReceipt({ tier1: [tier1Check()] });

    const text = renderFailureEnvelopes(failureEnvelopesFromReceipt(receipt));

    expect(text).toContain("## tier1: typecheck");
    expect(text).toContain("command: npm run typecheck");
    expect(text).toContain("exit code: 2");
    expect(text).toContain("failure hash: hash123");
    expect(text).toContain("full log: /logs/typecheck.log");
    expect(text).toContain("- src/a.ts(1,2): error TS1005: ';' expected.");
    expect(text).not.toContain("PASSED");
  });

  it("returns an empty string when there are no envelopes", () => {
    expect(renderFailureEnvelopes([])).toBe("");
    const passed = makeReceipt({
      passed: true,
      tier1: [tier1Check({ passed: true, exitCode: 0 })],
    });
    expect(renderFailureEnvelopes(failureEnvelopesFromReceipt(passed))).toBe("");
  });

  it("caps the rendered text at 1600 characters by default", () => {
    const failures = Array.from(
      { length: MAX_FAILURE_LINES },
      (_value, index) => `error ${index} ${"x".repeat(280)}`
    );
    const envelope = {
      source: "tier1" as const,
      checkId: "typecheck",
      command: "npm run typecheck",
      exitCode: 2,
      failureHash: "hash123",
      failures,
      fullLogPath: "/logs/typecheck.log",
    };

    const text = renderFailureEnvelopes([envelope]);

    expect(DEFAULT_MAX_RENDER_CHARS).toBe(1600);
    expect(text.length).toBeLessThanOrEqual(1600);
    expect(text).toContain("truncated");
  });

  it("honors a custom character cap", () => {
    const receipt = makeReceipt({ tier1: [tier1Check()] });

    const text = renderFailureEnvelopes(failureEnvelopesFromReceipt(receipt), 80);

    expect(text.length).toBeLessThanOrEqual(80);
  });
});
