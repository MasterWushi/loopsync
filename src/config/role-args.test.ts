import { describe, expect, it } from "vitest";
import { parseRoleArgs } from "./role-args.js";

describe("parseRoleArgs", () => {
  it("parses a harness and a model", () => {
    expect(parseRoleArgs(["builder=pi:deepseek-v4.1-flash"])).toEqual({
      builder: { harness: "pi", model: "deepseek-v4.1-flash" },
    });
  });

  it("parses a provider after the model", () => {
    expect(parseRoleArgs(["reviewer=codex:gpt-6.2-sol@openai"])).toEqual({
      reviewer: { harness: "codex", model: "gpt-6.2-sol", provider: "openai" },
    });
  });

  it("keeps colons that come after the harness in the model", () => {
    expect(parseRoleArgs(["builder=opencode:vendor/model:beta@proxy"])).toEqual({
      builder: { harness: "opencode", model: "vendor/model:beta", provider: "proxy" },
    });
  });

  it("parses fallback entries, with and without a provider", () => {
    expect(
      parseRoleArgs(["builder=pi:deepseek-v4.1-flash@opencode-go,fallback=opencode:deepseek-v4.1-flash,fallback=codex:gpt-6.2-sol@openai"])
    ).toEqual({
      builder: {
        harness: "pi",
        model: "deepseek-v4.1-flash",
        provider: "opencode-go",
        fallback: [
          { harness: "opencode", model: "deepseek-v4.1-flash" },
          { harness: "codex", model: "gpt-6.2-sol", provider: "openai" },
        ],
      },
    });
  });

  it("parses more than one role", () => {
    expect(parseRoleArgs(["builder=pi:glm-5.3", "reviewer=claude:claude-opus-5-5"])).toEqual({
      builder: { harness: "pi", model: "glm-5.3" },
      reviewer: { harness: "claude", model: "claude-opus-5-5" },
    });
  });

  it("trims spaces around the parts", () => {
    expect(parseRoleArgs([" builder = pi : glm-5.3 @ opencode-go "])).toEqual({
      builder: { harness: "pi", model: "glm-5.3", provider: "opencode-go" },
    });
  });

  it("rejects an unknown role", () => {
    expect(() => parseRoleArgs(["painter=pi:glm-5.3"])).toThrow(/Unknown role "painter"/);
  });

  it("rejects an unknown harness", () => {
    expect(() => parseRoleArgs(["builder=gpt:glm-5.3"])).toThrow(/Unknown harness "gpt"/);
  });

  it("rejects an empty model", () => {
    expect(() => parseRoleArgs(["builder=pi:"])).toThrow(/model is empty/);
  });

  it("rejects an empty provider", () => {
    expect(() => parseRoleArgs(["builder=pi:glm-5.3@"])).toThrow(/provider is empty/);
  });

  it("rejects the same role given twice", () => {
    expect(() => parseRoleArgs(["builder=pi:glm-5.3", "builder=pi:other"])).toThrow(
      /Role "builder" is set more than once/
    );
  });

  it("rejects a missing equals sign", () => {
    expect(() => parseRoleArgs(["builder"])).toThrow(/Invalid role override/);
  });

  it("rejects a missing colon", () => {
    expect(() => parseRoleArgs(["builder=pi"])).toThrow(/Use <harness>:<model>/);
  });

  it("rejects a comma segment that is not a fallback", () => {
    expect(() => parseRoleArgs(["builder=pi:glm-5.3,reviewer=codex:gpt-6.2-sol"])).toThrow(
      /Fallback entries start with "fallback="/
    );
  });

  it("rejects an empty value", () => {
    expect(() => parseRoleArgs(["  "])).toThrow(/role override is empty/i);
  });

  it("returns a schema-valid roles override", () => {
    const parsed = parseRoleArgs(["builder=pi:glm-5.3"]);
    expect(parsed.builder?.harness).toBe("pi");
    expect(parsed.builder?.model).toBe("glm-5.3");
  });
});
