import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CODEX_REASONING_EFFORTS,
  dropUnsupportedReasoningEffort,
} from "../src/harnesses/capabilities.js";
import { claudeWorkerSettingsPath } from "../src/harnesses/claude.js";
import { getHarness, harnessNames } from "../src/harnesses/index.js";
import { buildSpawnEnv, launchHarness } from "../src/harnesses/launch.js";
import type { HarnessLaunchOptions } from "../src/harnesses/types.js";
import {
  buildClaudeWorkerSettings,
  writeClaudeTelemetrySettings,
} from "../src/telemetry/claude-config.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "LOOPSYNC_HOME",
  "LOOPSYNC_CLAUDE_BIN",
] as const;

describe("harness capabilities and isolation", () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  let base: HarnessLaunchOptions;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-isolation-");
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.LOOPSYNC_HOME = join(dir, "home");
    base = {
      cwd: join(dir, "wt"),
      prompt: "p",
      mode: "work",
      timeoutSec: 10,
      mcpConfigDir: join(dir, "mcp"),
      logPath: join(dir, "worker.log"),
    };
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await removeTempDir(dir);
  });

  it("exposes capabilities on every harness", () => {
    for (const name of harnessNames) {
      const { capabilities } = getHarness(name);
      expect(capabilities.authLane).toBe("oauth_cli");
      expect(capabilities.supportsNativeReadOnlySandbox).toBe(name === "codex");
      expect(capabilities.supportsReasoningEffort).toBe(name !== "opencode");
    }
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
    expect([...CODEX_REASONING_EFFORTS]).not.toContain("none");
  });

  it("keeps a supported reasoningEffort and drops an unsupported one with a warning", () => {
    const codex = getHarness("codex").capabilities;
    expect(dropUnsupportedReasoningEffort(codex, "high", "codex")).toEqual({
      reasoningEffort: "high",
    });
    const dropped = dropUnsupportedReasoningEffort(codex, "none", "codex");
    expect(dropped.reasoningEffort).toBeUndefined();
    expect(dropped.warning).toMatch(/Dropped reasoningEffort "none" for codex/);
    expect(
      dropUnsupportedReasoningEffort(getHarness("claude").capabilities, "xhigh", "claude")
    ).toEqual({ reasoningEffort: "xhigh" });
    const pi = dropUnsupportedReasoningEffort(getHarness("pi").capabilities, "high", "pi");
    expect(pi).toEqual({ reasoningEffort: "high" });
    const piDropped = dropUnsupportedReasoningEffort(getHarness("pi").capabilities, "none", "pi");
    expect(piDropped.reasoningEffort).toBeUndefined();
    expect(piDropped.warning).toMatch(/pi/);
    expect(dropUnsupportedReasoningEffort(codex, undefined)).toEqual({});
  });

  it("strips API keys for claude and codex while other vars pass through", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    process.env.ANTHROPIC_AUTH_TOKEN = "auth-x";
    process.env.ANTHROPIC_BASE_URL = "https://proxy.example.test";
    process.env.OPENAI_API_KEY = "sk-openai-x";
    process.env.CODEX_API_KEY = "codex-x";

    const claudeEnv = buildSpawnEnv(getHarness("claude").buildArgv(base));
    expect(claudeEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(claudeEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(claudeEnv.ANTHROPIC_BASE_URL).toBe("https://proxy.example.test");
    expect(claudeEnv.OPENAI_API_KEY).toBe("sk-openai-x");
    expect(claudeEnv.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(claudeEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");

    const codexEnv = buildSpawnEnv(getHarness("codex").buildArgv(base));
    expect(codexEnv.OPENAI_API_KEY).toBeUndefined();
    expect(codexEnv.CODEX_API_KEY).toBeUndefined();
    expect(codexEnv.ANTHROPIC_API_KEY).toBe("sk-ant-x");

    // The real spawn honors envStrip too.
    await mkdir(base.cwd, { recursive: true });
    const claudeCommand = getHarness("claude").buildArgv(base);
    const result = await launchHarness(
      {
        ...claudeCommand,
        cmd: process.execPath,
        args: [
          "-e",
          "process.stdout.write(JSON.stringify([process.env.ANTHROPIC_API_KEY ?? null, process.env.ANTHROPIC_AUTH_TOKEN ?? null, process.env.ANTHROPIC_BASE_URL]))",
        ],
      },
      base
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout ?? "")).toEqual([null, null, "https://proxy.example.test"]);
  });

  it("disables all hooks only when the worker settings carry no telemetry hooks", () => {
    expect(buildClaudeWorkerSettings()).toEqual({
      disableAllHooks: true,
      autoMemoryEnabled: false,
    });
    const hooks = { SessionStart: [{ hooks: [{ type: "http", url: "http://127.0.0.1:1" }] }] };
    expect(buildClaudeWorkerSettings({ hooks })).toEqual({
      hooks,
      disableAllHooks: false,
      autoMemoryEnabled: false,
    });
    // A stray disableAllHooks or autoMemoryEnabled in the extra file never wins.
    expect(
      buildClaudeWorkerSettings({ hooks, disableAllHooks: true, autoMemoryEnabled: true })
    ).toMatchObject({ disableAllHooks: false, autoMemoryEnabled: false });
    expect(buildClaudeWorkerSettings({ hooks: {} })).toMatchObject({ disableAllHooks: true });
  });

  it("launches claude without telemetry with disableAllHooks true", async () => {
    const bin = join(dir, "fake-claude");
    await writeFile(bin, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(bin, 0o755);
    process.env.LOOPSYNC_CLAUDE_BIN = bin;
    await mkdir(base.cwd, { recursive: true });

    const command = getHarness("claude").buildArgv(base);
    const settingsPath = claudeWorkerSettingsPath(base.mcpConfigDir);
    expect(command.args[command.args.indexOf("--settings") + 1]).toBe(settingsPath);
    const result = await getHarness("claude").launch(base);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({
      disableAllHooks: true,
      autoMemoryEnabled: false,
    });
  });

  it("launches claude with telemetry hooks merged and disableAllHooks false", async () => {
    const bin = join(dir, "fake-claude");
    await writeFile(bin, "#!/bin/sh\necho ok\n", "utf8");
    await chmod(bin, 0o755);
    process.env.LOOPSYNC_CLAUDE_BIN = bin;
    await mkdir(base.cwd, { recursive: true });
    const telemetrySettingsPath = join(dir, "telemetry.settings.json");
    await writeClaudeTelemetrySettings(telemetrySettingsPath, {
      baseUrl: "http://127.0.0.1:1",
      taskId: "T1",
      attempt: 1,
    });

    const command = getHarness("claude").buildArgv({ ...base, telemetrySettingsPath });
    const settingsPath = claudeWorkerSettingsPath(base.mcpConfigDir);
    expect(command.args).not.toContain("--bare");
    expect(command.args[command.args.indexOf("--setting-sources") + 1]).toBe("");
    expect(command.args).toContain("--strict-mcp-config");
    expect(command.args[command.args.indexOf("--settings") + 1]).toBe(settingsPath);

    const result = await getHarness("claude").launch({ ...base, telemetrySettingsPath });
    expect(result.exitCode).toBe(0);
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    // User hooks are already excluded by --setting-sources ""; keep loopsync's own hooks on.
    expect(settings.disableAllHooks).toBe(false);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(Object.keys(settings.hooks)).toContain("SessionStart");
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
  });

  it("runs pi with its own agent dir, session dir, extension, skill, and ignored stdin", async () => {
    const agentDir = join(dir, "home", "pi-agent");
    const command = getHarness("pi").buildArgv(base);
    expect(command.env).toEqual({
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: join(base.cwd, ".loopsync", "sessions", "pi"),
    });
    expect(command.stdin).toBe("ignore");
    expect(command.args).toContain("--no-extensions");
    expect(command.args).toContain("--no-skills");
    expect(command.args).not.toContain("-e");
    const skill = command.args[command.args.indexOf("--skill") + 1];
    expect(skill).toMatch(/bundled-skills[\\/]loopsync-loop$/);

    const extension = join(agentDir, "extensions", "pi-opencode-go-cache");
    await mkdir(extension, { recursive: true });
    const withExtension = getHarness("pi").buildArgv(base).args;
    const noExt = withExtension.indexOf("--no-extensions");
    expect(withExtension.slice(noExt, noExt + 3)).toEqual(["--no-extensions", "-e", extension]);
  });

  it("denies git push and rm in the opencode config", () => {
    const command = getHarness("opencode").buildArgv(base);
    expect(command.args).toContain("--auto");
    const config = JSON.parse(command.env?.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.permissions).toEqual(
      expect.arrayContaining([
        { action: "shell", resource: "git push *", effect: "deny" },
        { action: "shell", resource: "rm *", effect: "deny" },
      ])
    );
  });
});
