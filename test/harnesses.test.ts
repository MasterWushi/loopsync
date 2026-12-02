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
import { defaultMcpServerCommand } from "../src/harnesses/mcp.js";
import { buildOpencodeArgv } from "../src/harnesses/opencode.js";
import { buildPiArgv } from "../src/harnesses/pi.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

/** Exact `-c` entries for loopsync's own MCP server, in conversion order. */
function loopsyncCodexConfig(): string[] {
  const server = defaultMcpServerCommand();
  return [
    "-c",
    `mcp_servers.loopsync.command=${JSON.stringify(server.command)}`,
    "-c",
    `mcp_servers.loopsync.args=[${server.args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
  ];
}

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
      maxBudgetUsd: 2.5,
    });
    expect(argv).toEqual([
      "-p",
      "do the task",
      "--mcp-config",
      "/tmp/loopsync-mcp.json",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "--verbose",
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

  it("builds Codex argv for writing and planning with the loopsync MCP server", () => {
    expect(buildCodexArgv({ prompt: "do it" })).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "workspace-write",
      "--json",
      ...loopsyncCodexConfig(),
      "do it",
    ]);
    expect(buildCodexArgv({ prompt: "plan it", planning: true })).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "read-only",
      "--json",
      ...loopsyncCodexConfig(),
      "plan it",
    ]);
  });

  it("passes pruned stdio MCP servers to Codex as -c overrides and keeps loopsync", () => {
    const extraMcpServers = {
      repo: { command: "repo-mcp", args: ["--flag"], env: { TOKEN: "x" } },
      loopsync: { command: "impostor" },
      remote: { type: "http", url: "https://example.test/mcp" },
    };
    const argv = buildCodexArgv({ prompt: "do it", cwd: dir, extraMcpServers });
    expect(argv).toEqual([
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "workspace-write",
      "--json",
      "-c",
      'mcp_servers.repo.command="repo-mcp"',
      "-c",
      'mcp_servers.repo.args=["--flag"]',
      "-c",
      'mcp_servers.repo.env_vars=["TOKEN"]',
      ...loopsyncCodexConfig(),
      "do it",
    ]);
    expect(argv.join("\n")).not.toContain("impostor");
    expect(argv.join("\n")).not.toContain("https://example.test/mcp");
    expect(argv.join("\n")).not.toContain('TOKEN="x"');
    expect(argv.join("\n")).not.toContain("TOKEN =");

    const command = getHarness("codex").buildArgv({
      cwd: dir,
      prompt: "do it",
      mode: "work",
      timeoutSec: 60,
      mcpConfigDir: join(dir, "mcp"),
      logPath: join(dir, "log"),
      extraMcpServers,
    });
    expect(command.env).toEqual({ TOKEN: "x" });
  });

  it("keeps Codex env inline only when two servers need different values for one key", () => {
    const command = getHarness("codex").buildArgv({
      cwd: dir,
      prompt: "do it",
      mode: "work",
      timeoutSec: 60,
      mcpConfigDir: join(dir, "mcp"),
      logPath: join(dir, "log"),
      extraMcpServers: {
        first: { command: "first-mcp", env: { TOKEN: "one", SHARED: "same" } },
        second: { command: "second-mcp", env: { TOKEN: "two" } },
        third: { command: "third-mcp", env: { SHARED: "same" } },
      },
    });
    expect(command.env).toEqual({ TOKEN: "one", SHARED: "same" });
    expect(command.args).toContain('mcp_servers.first.env_vars=["TOKEN", "SHARED"]');
    expect(command.args).toContain('mcp_servers.second.env={ TOKEN = "two" }');
    expect(command.args).toContain('mcp_servers.third.env_vars=["SHARED"]');
    expect(command.args).not.toContain('mcp_servers.second.env_vars=["TOKEN"]');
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
      "--auto",
      "do it",
    ]);
    expect(buildOpencodeArgv({ prompt: "plan it", mode: "plan", model: "openai/gpt" })).toEqual([
      "run",
      "--format",
      "json",
      "--auto",
      "--model",
      "openai/gpt",
      "plan it",
    ]);
  });

  it("passes a Pi provider only with a model", () => {
    const args = buildPiArgv({
      prompt: "do it",
      mode: "work",
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
    });
    expect(args.slice(args.indexOf("--provider"), args.indexOf("--provider") + 4)).toEqual([
      "--provider",
      "opencode-go",
      "--model",
      "deepseek-v4.1-flash",
    ]);
    expect(
      buildPiArgv({ prompt: "do it", mode: "work", model: "deepseek-v4.1-flash" })
    ).not.toContain("--provider");
    expect(buildPiArgv({ prompt: "do it", mode: "work", provider: "opencode-go" })).not.toContain(
      "--provider"
    );
  });

  it("passes the OpenCode provider as a model prefix only for bare model names", () => {
    expect(
      buildOpencodeArgv({
        prompt: "do it",
        mode: "work",
        model: "deepseek-v4.1-flash",
        provider: "opencode-go",
      })
    ).toEqual(["run", "--format", "json", "--auto", "--model", "opencode-go/deepseek-v4.1-flash", "do it"]);
    expect(
      buildOpencodeArgv({
        prompt: "do it",
        mode: "work",
        model: "openai/gpt",
        provider: "opencode-go",
      })
    ).toEqual(["run", "--format", "json", "--auto", "--model", "openai/gpt", "do it"]);
  });

  it("gives OpenCode the loopsync MCP server in OPENCODE_CONFIG_CONTENT", () => {
    const loopsync = defaultMcpServerCommand();
    const { env } = getHarness("opencode").buildArgv({
      cwd: dir,
      prompt: "do it",
      mode: "work",
      timeoutSec: 60,
      mcpConfigDir: join(dir, "mcp"),
      logPath: join(dir, "log"),
      extraMcpServers: {
        repo: { command: "repo-mcp", args: ["--flag"], env: { TOKEN: "x" } },
        loopsync: { command: "impostor" },
        remote: { type: "http", url: "https://example.test/mcp" },
      },
    });
    expect(env?.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      mcp: {
        repo: {
          type: "local",
          command: ["repo-mcp", "--flag"],
          enabled: true,
          environment: { TOKEN: "x" },
        },
        loopsync: {
          type: "local",
          command: [loopsync.command, ...loopsync.args],
          enabled: true,
        },
      },
      permissions: [
        { action: "shell", resource: "git push *", effect: "deny" },
        { action: "shell", resource: "rm *", effect: "deny" },
      ],
    });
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

describe("harness reasoning effort", () => {
  const base = {
    cwd: "/repo/.loopsync/worktrees/r--T1",
    prompt: "p",
    mode: "work" as const,
    timeoutSec: 60,
    mcpConfigDir: "/tmp/mcp",
    logPath: "/tmp/log",
  };

  it("passes Claude --effort only when reasoningEffort is set", () => {
    const args = getHarness("claude").buildArgv({ ...base, reasoningEffort: "xhigh" }).args;
    expect(args[args.indexOf("--effort") + 1]).toBe("xhigh");
    expect(args.filter((arg) => arg === "--effort")).toHaveLength(1);
    expect(getHarness("claude").buildArgv(base).args).not.toContain("--effort");
    expect(
      buildClaudeArgv({
        prompt: "p",
        cwd: "/r",
        mcpConfigPath: "/m.json",
        reasoningEffort: "high",
      })
    ).toEqual([
      "-p",
      "p",
      "--mcp-config",
      "/m.json",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "--verbose",
      "--max-budget-usd",
      "15",
      "--effort",
      "high",
    ]);
  });

  it("passes Codex -c model_reasoning_effort only when reasoningEffort is set", () => {
    const args = getHarness("codex").buildArgv({ ...base, reasoningEffort: "max" }).args;
    const index = args.indexOf("model_reasoning_effort=max");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(args[index - 1]).toBe("-c");
    expect(args.filter((arg) => arg.startsWith("model_reasoning_effort="))).toHaveLength(1);
    expect(getHarness("codex").buildArgv(base).args.join("\n")).not.toContain(
      "model_reasoning_effort"
    );
    expect(buildCodexArgv({ prompt: "p", reasoningEffort: "high" })).toContain(
      "model_reasoning_effort=high"
    );
  });

  it("passes Pi --thinking only when reasoningEffort is set", () => {
    const args = getHarness("pi").buildArgv({ ...base, reasoningEffort: "minimal" }).args;
    expect(args[args.indexOf("--thinking") + 1]).toBe("minimal");
    expect(args.filter((arg) => arg === "--thinking")).toHaveLength(1);
    expect(getHarness("pi").buildArgv(base).args).not.toContain("--thinking");
    const plan = buildPiArgv({ prompt: "p", mode: "plan", reasoningEffort: "off" });
    expect(plan[plan.indexOf("--thinking") + 1]).toBe("off");
  });

  it("ignores reasoningEffort on OpenCode", () => {
    expect(getHarness("opencode").buildArgv({ ...base, reasoningEffort: "high" })).toEqual(
      getHarness("opencode").buildArgv(base)
    );
  });

  it("lists the allowed reasoning efforts per harness", () => {
    expect(getHarness("claude").capabilities.allowedReasoningEfforts).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(getHarness("codex").capabilities.allowedReasoningEfforts).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(getHarness("pi").capabilities.allowedReasoningEfforts).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(getHarness("opencode").capabilities.allowedReasoningEfforts).toEqual([]);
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

  it("adds --model only when a model is set", () => {
    for (const mode of ["work", "plan"] as const) {
      const withModel = getHarness("claude").buildArgv({ ...base, mode, model: "claude-opus-5-5" });
      expect(withModel.args[withModel.args.indexOf("--model") + 1]).toBe("claude-opus-5-5");
      expect(withModel.args.filter((arg) => arg === "--model")).toHaveLength(1);
      const without = getHarness("claude").buildArgv({ ...base, mode });
      expect(without.args).not.toContain("--model");
    }
    expect(
      buildClaudeArgv({ prompt: "p", cwd: "/r", mcpConfigPath: "/m.json", model: "sonnet" }).slice(-2)
    ).toEqual(["--model", "sonnet"]);
  });

  it("keeps frozen harness argv without a model unchanged", () => {
    for (const name of ["codex", "pi", "opencode"] as const) {
      const { args } = getHarness(name).buildArgv({ ...base, mode: "work" });
      expect(args).not.toContain("--model");
    }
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
    expect(args[sourceIndex + 1]).toBe("");
  });

  it("keeps the legacy Claude Code argv when inheritUserSettings is true", () => {
    const argv = buildClaudeArgv({
      prompt: "p",
      cwd: base.cwd,
      mcpConfigPath: "/m/loopsync-mcp.json",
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
      "--max-budget-usd",
      "1",
    ]);
  });

  for (const inheritUserSettings of [false, true]) {
    it(`adds the telemetry --settings file with inheritUserSettings=${inheritUserSettings} and never --bare`, () => {
      const settingsPath = "/repo/.loopsync/runs/r/telemetry/T1-a1.settings.json";
      const token = "tok-secret-123";
      const command = getHarness("claude").buildArgv({
        ...base,
        inheritUserSettings,
        telemetrySettingsPath: settingsPath,
        telemetryEnv: { LOOPSYNC_TELEMETRY_TOKEN: token, CLAUDE_CODE_ENABLE_TELEMETRY: "1" },
      });
      const index = command.args.indexOf("--settings");
      expect(index).toBeGreaterThanOrEqual(0);
      // Isolated workers get one per-worker file that merges in the telemetry hooks.
      expect(command.args[index + 1]).toBe(
        inheritUserSettings ? settingsPath : "/tmp/mcp/claude-worker-settings.json"
      );
      expect(command.args.filter((arg) => arg === "--settings")).toHaveLength(1);
      expect(command.args).not.toContain("--bare");
      expect(command.args.includes("--setting-sources")).toBe(!inheritUserSettings);
      expect(command.args.join(" ")).not.toContain(token);
      expect(command.env).toEqual({
        ...(inheritUserSettings
          ? {}
          : { ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }),
        LOOPSYNC_TELEMETRY_TOKEN: token,
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      });
    });
  }

  it("adds no --settings and no env without telemetry options when inheriting user settings", () => {
    const command = getHarness("claude").buildArgv({ ...base, inheritUserSettings: true });
    expect(command.args).not.toContain("--settings");
    expect(command.env).toBeUndefined();
  });

  it("ignores telemetry options in the frozen harnesses", () => {
    const telemetry = {
      telemetrySettingsPath: "/s.json",
      telemetryEnv: { LOOPSYNC_TELEMETRY_TOKEN: "tok" },
    };
    for (const name of ["codex", "pi", "opencode"] as const) {
      expect(getHarness(name).buildArgv({ ...base, ...telemetry })).toEqual(
        getHarness(name).buildArgv(base)
      );
    }
  });

  it("isolates Codex and drops the flags when inheritUserSettings is true", () => {
    const isolated = getHarness("codex").buildArgv(base).args;
    expect(isolated).toContain("--ignore-user-config");
    expect(isolated).toContain("--ignore-rules");
    expect(isolated[0]).toBe("exec");
    const inherited = buildCodexArgv({
      prompt: "p",
      inheritUserSettings: true,
    });
    expect(inherited).toEqual([
      "exec",
      "--sandbox",
      "workspace-write",
      "--json",
      ...loopsyncCodexConfig(),
      "p",
    ]);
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

  it("isolates OpenCode with an env var and keeps the MCP config either way", () => {
    const isolated = getHarness("opencode").buildArgv(base);
    expect(isolated.args).toEqual(["run", "--format", "json", "--auto", "p"]);
    expect(isolated.env?.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(isolated.env?.OPENCODE_CONFIG_CONTENT).toContain('"loopsync"');
    const inherited = getHarness("opencode").buildArgv({
      ...base,
      inheritUserSettings: true,
    });
    expect(inherited.env?.OPENCODE_DISABLE_CLAUDE_CODE).toBeUndefined();
    expect(inherited.env?.OPENCODE_CONFIG_CONTENT).toContain('"loopsync"');
  });
});
