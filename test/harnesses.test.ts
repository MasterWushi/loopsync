import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeArgv, writeClaudeMcpConfig } from "../src/harnesses/claude.js";
import { buildCodexArgv } from "../src/harnesses/codex.js";
import { getHarness } from "../src/harnesses/index.js";
import { buildOpencodeArgv } from "../src/harnesses/opencode.js";
import { buildPiArgv } from "../src/harnesses/pi.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

describe("harness launchers", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-harness-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("builds Claude Code argv exactly", () => {
    const argv = buildClaudeArgv({
      prompt: "do the task",
      cwd: dir,
      mcpConfigPath: "/tmp/loopsync-mcp.json",
      maxTurns: 7,
      maxBudgetUsd: 2.5,
    });
    expect(argv).toEqual([
      "-p",
      "do the task",
      "--mcp-config",
      "/tmp/loopsync-mcp.json",
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-turns",
      "7",
      "--max-budget-usd",
      "2.5",
    ]);
  });

  it("writes an MCP config pointing at loopsync-mcp", async () => {
    const config = await writeClaudeMcpConfig({ directory: dir });
    expect(config.path).toBe(join(dir, "loopsync-mcp.json"));
    const parsed = JSON.parse(await readFile(config.path, "utf8"));
    expect(parsed).toEqual({
      mcpServers: { loopsync: { command: "loopsync-mcp", args: [] } },
    });
  });

  it("builds Codex argv for writing and planning", () => {
    expect(buildCodexArgv({ prompt: "do it", cwd: dir })).toEqual([
      "exec",
      "--sandbox",
      "workspace-write",
      "--json",
      "do it",
    ]);
    expect(buildCodexArgv({ prompt: "plan it", cwd: dir, planning: true })).toEqual([
      "exec",
      "--sandbox",
      "read-only",
      "--json",
      "plan it",
    ]);
  });

  it("builds headless Pi argv with JSON output and a read-only plan mode", () => {
    expect(buildPiArgv({ prompt: "do it", mode: "work" })).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "do it",
    ]);
    expect(buildPiArgv({ prompt: "plan it", mode: "plan", model: "anthropic/claude" })).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--model",
      "anthropic/claude",
      "--tools",
      "read",
      "plan it",
    ]);
  });

  it("builds headless OpenCode argv with JSON output and a model", () => {
    expect(buildOpencodeArgv({ prompt: "do it", mode: "work" })).toEqual([
      "run",
      "--format",
      "json",
      "do it",
    ]);
    expect(buildOpencodeArgv({ prompt: "plan it", mode: "plan", model: "openai/gpt" })).toEqual([
      "run",
      "--format",
      "json",
      "--model",
      "openai/gpt",
      "plan it",
    ]);
  });

  it("exposes all four harnesses through getHarness", () => {
    expect(["claude", "codex", "pi", "opencode"].map((name) => getHarness(name).name)).toEqual([
      "claude",
      "codex",
      "pi",
      "opencode",
    ]);
    expect(() => getHarness("missing")).toThrow(/Unknown harness/);
  });
});

describe("claude worker permissions", () => {
  const base = {
    cwd: "/repo/.loopsync/worktrees/r--T1",
    prompt: "p",
    timeoutSec: 60,
    mcpConfigDir: "/tmp/mcp",
    logPath: "/tmp/log",
  };

  it("pre-allows only edit, read-only git, and loopsync MCP tools in work mode", () => {
    const { args } = getHarness("claude").buildArgv({ ...base, mode: "work" });
    const allowed = args[args.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    expect(args).toContain("--allowedTools");
    expect(allowed).toContain("Edit");
    expect(allowed).toContain("Bash(git status:*)");
    expect(allowed.some((tool) => tool.includes("git commit") || tool.includes("git add"))).toBe(false);
    expect(allowed).toContain("mcp__loopsync__verify");
    expect(allowed.some((tool) => tool.includes("push") || tool.includes("reset"))).toBe(false);
  });

  it("adds no allowed tools in plan mode", () => {
    const { args } = getHarness("claude").buildArgv({ ...base, mode: "plan" });
    expect(args).not.toContain("--allowedTools");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("plan");
  });
});
