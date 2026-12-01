import { describe, expect, it } from "vitest";
import { parseArrayFlag, parseObjectFlag, storeFlagValue } from "../src/bin/cli-args.js";

describe("CLI array flags", () => {
  it("parses a JSON array and keeps commas inside an entry", () => {
    expect(parseArrayFlag('["Adds X, keeps Y", "Docs updated"]')).toEqual([
      "Adds X, keeps Y",
      "Docs updated",
    ]);
  });

  it("falls back to comma-separated values", () => {
    expect(parseArrayFlag("a, b,,c ")).toEqual(["a", "b", "c"]);
    expect(parseArrayFlag("")).toEqual([]);
  });

  it("rejects malformed JSON arrays", () => {
    expect(() => parseArrayFlag('["unterminated"')).toThrow(/Invalid JSON array/);
    expect(() => parseArrayFlag("[1,2]")).toThrow(/array of strings/);
  });

  it("parses a JSON object flag", () => {
    expect(
      parseObjectFlag('{"passed":true,"reviewer":"alice","summary":"Looks good"}')
    ).toEqual({ passed: true, reviewer: "alice", summary: "Looks good" });
  });

  it("rejects malformed JSON objects", () => {
    expect(() => parseObjectFlag("{oops")).toThrow(/Invalid JSON object/);
    expect(() => parseObjectFlag('["not","an","object"]')).toThrow(/must be an object/);
    expect(() => parseObjectFlag("null")).toThrow(/must be an object/);
  });
});

describe("CLI repeatable --role flags", () => {
  it("collects two --role values in order and keeps each value intact", () => {
    const input: Record<string, unknown> = {};
    storeFlagValue(input, "roles", "builder=pi:m1@prov,fallback=opencode:m2");
    storeFlagValue(input, "roles", "reviewer=codex:m3");
    expect(input.roles).toEqual([
      "builder=pi:m1@prov,fallback=opencode:m2",
      "reviewer=codex:m3",
    ]);
  });

  it("appends to an existing roles array", () => {
    const input: Record<string, unknown> = { roles: ["builder=pi:m1"] };
    storeFlagValue(input, "roles", "reviewer=codex:m2");
    expect(input.roles).toEqual(["builder=pi:m1", "reviewer=codex:m2"]);
  });

  it("keeps last-value-wins for flags that are not repeatable", () => {
    const input: Record<string, unknown> = {};
    storeFlagValue(input, "harness", "pi");
    storeFlagValue(input, "harness", "codex");
    expect(input.harness).toBe("codex");
  });
});
