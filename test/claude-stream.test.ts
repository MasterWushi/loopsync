import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseClaudeStream } from "../src/telemetry/claude-stream.js";

const fixture = readFileSync(
  fileURLToPath(new URL("./fixtures/claude-stream-result.jsonl", import.meta.url)),
  "utf8",
);

describe("parseClaudeStream", () => {
  it("extracts attempt.metrics fields from a recorded result line", () => {
    const metrics = parseClaudeStream(fixture);
    expect(metrics).toMatchObject({
      sessionId: "00000000-0000-4000-8000-000000000001",
      subtype: "success",
      isError: false,
      numTurns: 31,
      durationMs: 92458,
      durationApiMs: 88120,
      totalCostUsd: 0.6131064,
      usage: {
        inputTokens: 7732,
        outputTokens: 8111,
        cacheReadTokens: 535392,
        cacheCreationTokens: 39110,
      },
      parseErrors: 0,
    });
    expect(metrics.modelUsage).toHaveProperty("claude-opus-5-5");
    expect(metrics.cacheHitRate).toBeCloseTo(535392 / (7732 + 535392 + 39110), 10);
  });

  it("counts permission denials per tool without inputs by default", () => {
    const metrics = parseClaudeStream(fixture);
    expect(metrics.permissionDenials).toEqual([
      { toolName: "Bash", count: 2 },
      { toolName: "WebFetch", count: 1 },
    ]);
    expect(JSON.stringify(metrics)).not.toContain("git push");
  });

  it("includes tool inputs only when content is true", () => {
    const metrics = parseClaudeStream(fixture, { content: true });
    expect(metrics.permissionDenials).toEqual([
      {
        toolName: "Bash",
        count: 2,
        toolInputs: [{ command: "ls /outside" }, { command: "git push" }],
      },
      { toolName: "WebFetch", count: 1, toolInputs: [{ url: "https://example.com" }] },
    ]);
  });

  it("reports subtype missing when there is no result message", () => {
    const withoutResult = fixture
      .split("\n")
      .filter((line) => !line.includes('"type":"result"'))
      .join("\n");
    const metrics = parseClaudeStream(withoutResult);
    expect(metrics.subtype).toBe("missing");
    expect(metrics.sessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(metrics.isError).toBeNull();
    expect(metrics.totalCostUsd).toBeNull();
    expect(metrics.cacheHitRate).toBeNull();
    expect(metrics.permissionDenials).toEqual([]);
  });

  it("counts non-JSON lines as parse errors and still finds the result", () => {
    const noisy = `warning: something on stdout\n${fixture}\n{not json\n42\n\n`;
    const metrics = parseClaudeStream(noisy);
    expect(metrics.parseErrors).toBe(3);
    expect(metrics.subtype).toBe("success");
  });

  it("returns a null cacheHitRate when all prompt token counts are zero", () => {
    const line = JSON.stringify({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      session_id: "s",
      usage: {
        input_tokens: 0,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
    const metrics = parseClaudeStream(line);
    expect(metrics.subtype).toBe("error_max_turns");
    expect(metrics.isError).toBe(true);
    expect(metrics.cacheHitRate).toBeNull();
    expect(metrics.usage.outputTokens).toBe(5);
  });

  it("handles empty input", () => {
    const metrics = parseClaudeStream("");
    expect(metrics).toMatchObject({ subtype: "missing", sessionId: null, parseErrors: 0 });
  });
});
