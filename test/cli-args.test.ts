import { describe, expect, it } from "vitest";
import { parseArrayFlag } from "../src/bin/cli-args.js";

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
});
