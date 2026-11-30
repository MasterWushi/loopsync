import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  loopsyncConfigSchema,
} from "../src/adapters/detector.js";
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
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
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

  it("writes pruned servers with loopsync last-wins and mode 0600", async () => {
    const config = await writeClaudeMcpConfig({
      directory: dir,
      extraServers: {
        repo: { command: "repo-mcp", env: { TOKEN: "x" } },
        loopsync: { command: "impostor" },
      },
    });
    const parsed = JSON.parse(await readFile(config.path, "utf8"));
    expect(parsed.mcpServers.repo).toEqual({ command: "repo-mcp", env: { TOKEN: "x" } });
    expect(parsed.mcpServers.loopsync).not.toEqual({ command: "impostor" });
    expect(parsed.mcpServers.loopsync.command).toBe("loopsync-mcp");
    expect((await stat(config.path)).mode & 0o777).toBe(0o600);
  });

  it("gives each worker a distinct MCP config path", async () => {
    const first = await writeClaudeMcpConfig({ directory: join(dir, "T1") });
    const second = await writeClaudeMcpConfig({ directory: join(dir, "T2") });
    expect(first.path).not.toBe(second.path);
    expect(first.path).toContain(join(dir, "T1"));
    expect(second.path).toContain(join(dir, "T2"));
  });

  it("builds Codex argv for writing and planning", () => {
    expect(buildCodexArgv({ prompt: "do it", cwd: dir })).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "workspace-write",
      "--json",
      "do it",
    ]);
    expect(buildCodexArgv({ prompt: "plan it", cwd: dir, planning: true })).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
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
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
      "do it",
    ]);
    expect(buildPiArgv({ prompt: "plan it", mode: "plan", model: "anthropic/claude" })).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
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

describe("harness isolation from user settings", () => {
  const base = {
    cwd: "/repo/.loopsync/worktrees/r--T1",
    prompt: "p",
    mode: "work" as const,
    timeoutSec: 60,
    mcpConfigDir: "/tmp/mcp",
    logPath: "/tmp/log",
  };

  it("defaults harness.inheritUserSettings to false", () => {
    expect(loopsyncConfigSchema.parse({}).harness.inheritUserSettings).toBe(false);
    expect(DEFAULT_LOOPSYNC_CONFIG.harness.inheritUserSettings).toBe(false);
  });

  it("isolates Claude Code and keeps the loopsync MCP config", () => {
    const { args } = getHarness("claude").buildArgv(base);
    expect(args).toContain("--mcp-config");
    expect(args).toContain("--strict-mcp-config");
    const sourceIndex = args.indexOf("--setting-sources");
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(args[sourceIndex + 1]).toBe("project,local");
  });

  it("keeps the legacy Claude Code argv when inheritUserSettings is true", () => {
    const argv = buildClaudeArgv({
      prompt: "p",
      cwd: base.cwd,
      mcpConfigPath: "/m/loopsync-mcp.json",
      maxTurns: 3,
      maxBudgetUsd: 1,
      inheritUserSettings: true,
    });
    expect(argv).toEqual([
      "-p",
      "p",
      "--mcp-config",
      "/m/loopsync-mcp.json",
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-turns",
      "3",
      "--max-budget-usd",
      "1",
    ]);
  });

  it("isolates Codex and drops the flags when inheritUserSettings is true", () => {
    const isolated = getHarness("codex").buildArgv(base).args;
    expect(isolated).toContain("--ignore-user-config");
    expect(isolated).toContain("--ignore-rules");
    expect(isolated[0]).toBe("exec");
    const inherited = buildCodexArgv({
      prompt: "p",
      cwd: base.cwd,
      inheritUserSettings: true,
    });
    expect(inherited).toEqual(["exec", "--sandbox", "workspace-write", "--json", "p"]);
  });

  it("isolates Pi and drops the flags when inheritUserSettings is true", () => {
    const isolated = getHarness("pi").buildArgv(base).args;
    for (const flag of [
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
    ]) {
      expect(isolated).toContain(flag);
    }
    const inherited = buildPiArgv({
      prompt: "p",
      mode: "work",
      inheritUserSettings: true,
    });
    expect(inherited).toEqual(["-p", "--mode", "json", "--no-session", "p"]);
  });

  it("isolates OpenCode with an env var and drops it when inheritUserSettings is true", () => {
    const isolated = getHarness("opencode").buildArgv(base);
    expect(isolated.args).toEqual(["run", "--format", "json", "p"]);
    expect(isolated.env).toEqual({ OPENCODE_DISABLE_CLAUDE_CODE: "1" });
    const inherited = getHarness("opencode").buildArgv({
      ...base,
      inheritUserSettings: true,
    });
    expect(inherited.env).toBeUndefined();
  });
});
