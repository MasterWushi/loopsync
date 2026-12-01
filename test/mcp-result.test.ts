import { describe, expect, it } from "vitest";
import { formatMcpResult } from "../src/bin/mcp-result.js";

describe("formatMcpResult", () => {
  it("drops excerpts of passed checks, keeps failed excerpts, and prints compact JSON", () => {
    const text = formatMcpResult({
      passed: false,
      tier1: [
        { id: "test", passed: true, excerpt: "long log", fullLogPath: "/l/test.log" },
        { id: "build", passed: false, excerpt: "error TS2304", fullLogPath: "/l/build.log" },
      ],
      candidate: { verify: { tier1: [{ id: "typecheck", passed: true, excerpt: "ok" }] } },
    });
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toEqual({
      passed: false,
      tier1: [
        { id: "test", passed: true, fullLogPath: "/l/test.log" },
        { id: "build", passed: false, excerpt: "error TS2304", fullLogPath: "/l/build.log" },
      ],
      candidate: { verify: { tier1: [{ id: "typecheck", passed: true }] } },
    });
  });

  it("prints null for an undefined result", () => {
    expect(formatMcpResult(undefined)).toBe("null");
  });
});
