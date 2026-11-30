import { describe, expect, it } from "vitest";
import { MCP_SERVER_INSTRUCTIONS } from "../src/bin/mcp-instructions.js";

describe("MCP server instructions", () => {
  it("is non-empty, short, and names the entry-point skill", () => {
    expect(MCP_SERVER_INSTRUCTIONS.trim().length).toBeGreaterThan(0);
    expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(1500);
    expect(MCP_SERVER_INSTRUCTIONS).toContain("loopsync-run");
    expect(MCP_SERVER_INSTRUCTIONS).toContain("start");
    expect(MCP_SERVER_INSTRUCTIONS).toContain("wave");
    expect(MCP_SERVER_INSTRUCTIONS).toMatch(/approval/);
  });
});
