import { execFile, spawn } from "node:child_process";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runConfig } from "../src/actions/config.js";
import { runProfile } from "../src/actions/profile.js";
import { loopsyncConfigSchema } from "../src/adapters/detector.js";
import { defaultRoles, resolveRoles, roleNames } from "../src/config/roles.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = join(REPO_ROOT, "src", "bin", "loopsync.ts");
const MCP = join(REPO_ROOT, "src", "bin", "loopsync-mcp.ts");

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function homeEnv(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await tempDir("loopsync-home-");
  return { home, env: { LOOPSYNC_HOME: home } };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Files under `dir`, minus the repo registry that every action call may update. */
async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !(entry.parentPath === dir && entry.name === "repos.json"))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

describe("resolveRoles", () => {
  it("uses the built-in defaults when no layer is set", async () => {
    const { env } = await homeEnv();
    const result = await resolveRoles({ env });
    const pick = (role: (typeof roleNames)[number]) => {
      const { harness, model, provider, reasoningEffort } = result.roles[role];
      return { harness, model, provider, reasoningEffort };
    };
    expect(pick("orchestrator")).toEqual({
      harness: "claude",
      model: "claude-opus-5-5",
      provider: undefined,
      reasoningEffort: undefined,
    });
    expect(pick("builder")).toEqual({
      harness: "claude",
      model: "deepseek-v4.1-flash",
      provider: undefined,
      reasoningEffort: undefined,
    });
    expect(result.roles.builder.fallback).toEqual([
      { harness: "pi", model: "deepseek-v4.1-flash", provider: "opencode-go" },
    ]);
    expect(pick("reviewer")).toEqual({
      harness: "claude",
      model: "deepseek-v4.1-flash",
      provider: undefined,
      reasoningEffort: undefined,
    });
    expect(result.roles.reviewer.toolProfile).toBe("reviewer_readonly");
    expect(result.roles.reviewer.fallback).toEqual([
      { harness: "pi", model: "deepseek-v4.1-flash", provider: "opencode-go" },
    ]);
    for (const role of ["explore", "deslop"] as const) {
      expect(result.roles[role].harness).toBe("pi");
      expect(result.roles[role].model).toBe("deepseek-v4.1-flash");
    }
    expect(result.roles.orchestrator.envStrip).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
    expect(result.roles.reviewer.envStrip).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
    expect(Object.values(result.sources).every((source) => source === "default")).toBe(true);
    expect(result.activeProfile).toBeNull();
    expect(result.catalog).toBeNull();
  });

  it("applies each layer in order: cli > repo > profile > config > defaults", async () => {
    const { home, env } = await homeEnv();
    await writeJson(join(home, "config.json"), {
      roles: {
        builder: { model: "from-config" },
        reviewer: { model: "from-config" },
        explore: { model: "from-config" },
        deslop: { model: "from-config" },
      },
    });
    await writeJson(join(home, "profiles.json"), {
      active: "fast-go",
      profiles: {
        "fast-go": {
          roles: {
            builder: { model: "from-profile" },
            reviewer: { model: "from-profile" },
            explore: { model: "from-profile" },
          },
        },
        other: { roles: { builder: { model: "from-other-profile" } } },
      },
    });
    await writeJson(join(home, "models.json"), { models: { "from-config": { contextWindow: 1 } } });
    const result = await resolveRoles({
      env,
      repoRoles: { builder: { model: "from-repo" }, reviewer: { model: "from-repo" } },
      cli: { builder: { model: "from-cli", harness: "opencode" } },
    });
    expect(result.roles.builder.model).toBe("from-cli");
    expect(result.roles.builder.harness).toBe("opencode");
    expect(result.roles.reviewer.model).toBe("from-repo");
    expect(result.roles.explore.model).toBe("from-profile");
    expect(result.roles.deslop.model).toBe("from-config");
    expect(result.roles.orchestrator.model).toBe("claude-opus-5-5");
    expect(result.sources).toEqual({
      orchestrator: "default",
      builder: "cli",
      reviewer: "repo",
      explore: "profile",
      deslop: "config",
    });
    // Fields a higher layer leaves unset keep the lower layer's value.
    expect(result.roles.builder.provider).toBeUndefined();
    expect(result.roles.builder.toolProfile).toBe("builder_scoped");
    expect(result.roles.reviewer.reasoningEffort).toBeUndefined();
    expect(result.roles.reviewer.toolProfile).toBe("reviewer_readonly");
    expect(result.activeProfile).toBe("fast-go");
    expect(result.catalog?.models["from-config"]).toEqual({ contextWindow: 1 });
  });

  it("rejects an active profile that is not defined", async () => {
    const { home, env } = await homeEnv();
    await writeJson(join(home, "profiles.json"), { active: "gone", profiles: {} });
    await expect(resolveRoles({ env })).rejects.toThrow(/gone/);
  });

  it("returns a fresh copy of the defaults", () => {
    const first = defaultRoles();
    first.builder.envStrip.push("X");
    expect(defaultRoles().builder.envStrip).toEqual([]);
  });

  it("accepts optional roles in loopsync.json", () => {
    const parsed = loopsyncConfigSchema.parse({ roles: { builder: { model: "m", harness: "pi" } } });
    expect(parsed.roles?.builder?.model).toBe("m");
    expect(loopsyncConfigSchema.parse({}).roles).toBeUndefined();
    expect(() => loopsyncConfigSchema.parse({ roles: { painter: {} } })).toThrow();
  });
});

describe("profile and config actions", () => {
  it("lists and switches profiles inside LOOPSYNC_HOME", async () => {
    const { home, env } = await homeEnv();
    await writeJson(join(home, "profiles.json"), {
      profiles: { "all-claude": { description: "Claude everywhere" }, "fast-go": {} },
    });
    const listed = await runProfile({ op: "list" }, env);
    expect(listed).toMatchObject({
      op: "list",
      active: null,
      profiles: [
        { name: "all-claude", description: "Claude everywhere", active: false, builtin: false },
        { name: "claude-deepseek", active: false, builtin: true },
        { name: "fast-go", active: false, builtin: false },
        { name: "opus", active: false, builtin: true },
        { name: "pi-deepseek", active: false, builtin: true },
      ],
    });
    const used = await runProfile({ op: "use", name: "fast-go" }, env);
    expect(used).toEqual({ op: "use", path: join(home, "profiles.json"), active: "fast-go", previous: null });
    expect((await resolveRoles({ env })).activeProfile).toBe("fast-go");
    await expect(runProfile({ op: "use", name: "missing" }, env)).rejects.toThrow(/Unknown profile/);
    await expect(runProfile({ op: "use" }, env)).rejects.toThrow(/needs a profile name/);
  });

  it("gets and sets dotted keys in config.json", async () => {
    const { home, env } = await homeEnv();
    expect(await runConfig({ op: "get", key: "roles.builder.model" }, env)).toMatchObject({ value: null });
    const set = await runConfig({ op: "set", key: "roles.builder.model", value: "deepseek-v5-flash" }, env);
    expect(set).toMatchObject({ op: "set", value: "deepseek-v5-flash", previous: null });
    // A numeric-looking model id stays a string.
    await runConfig({ op: "set", key: "roles.reviewer.model", value: "1017" }, env);
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8"))).toEqual({
      roles: { builder: { model: "deepseek-v5-flash" }, reviewer: { model: "1017" } },
    });
    expect(await runConfig({ op: "get", key: "roles.builder.model" }, env)).toMatchObject({
      value: "deepseek-v5-flash",
    });
    expect((await resolveRoles({ env })).roles.builder.model).toBe("deepseek-v5-flash");
    await expect(runConfig({ op: "set", key: "roles.painter.model", value: "x" }, env)).rejects.toThrow(
      /Invalid value/
    );
    await expect(runConfig({ op: "set", key: "roles.__proto__.x", value: "x" }, env)).rejects.toThrow(
      /Invalid config key/
    );
    await expect(runConfig({ op: "set", key: "roles.builder.model" }, env)).rejects.toThrow(/needs a value/);
    expect(await listFiles(home)).toEqual(["config.json"]);
  });
});

describe("profile and config surfaces", () => {
  async function surfaceSetup() {
    const home = await tempDir("loopsync-home-");
    const userHome = await tempDir("loopsync-user-home-");
    const repo = await tempDir("loopsync-repo-");
    await mkdir(home, { recursive: true });
    await writeJson(join(home, "profiles.json"), { profiles: { "fast-go": {}, "all-claude": {} } });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: userHome,
      LOOPSYNC_HOME: home,
      LOOPSYNC_REPO_ROOT: repo,
      LOOPSYNC_WORKER: "1",
    };
    return { home, userHome, repo, env };
  }

  it("works from the CLI and writes only inside LOOPSYNC_HOME", async () => {
    const { home, userHome, repo, env } = await surfaceSetup();
    const cli = async (args: string[]) =>
      JSON.parse((await execFileAsync(process.execPath, [TSX, CLI, ...args, "--json"], { env, cwd: repo })).stdout);
    expect(await cli(["profile", "use", "fast-go"])).toMatchObject({ op: "use", active: "fast-go" });
    expect(await cli(["config", "set", "roles.builder.model", "deepseek-v5-flash"])).toMatchObject({
      op: "set",
      value: "deepseek-v5-flash",
    });
    expect(await cli(["config", "get", "roles.builder.model"])).toMatchObject({ value: "deepseek-v5-flash" });
    expect(await cli(["profile", "list"])).toMatchObject({ active: "fast-go" });
    expect(await listFiles(home)).toEqual(["config.json", "profiles.json"]);
    expect(await listFiles(userHome)).toEqual([]);
    expect(await listFiles(repo)).toEqual([]);
  }, 60_000);

  it("works from MCP and writes only inside LOOPSYNC_HOME", async () => {
    const { home, userHome, repo, env } = await surfaceSetup();
    const calls = [
      { name: "profile", arguments: { op: "use", name: "all-claude" } },
      { name: "config", arguments: { op: "set", key: "roles.builder.model", value: "glm-5.3" } },
    ];
    const results = await callMcpTools(env, repo, calls);
    expect(results[0]).toMatchObject({ op: "use", active: "all-claude" });
    expect(results[1]).toMatchObject({ op: "set", value: "glm-5.3" });
    expect(JSON.parse(await readFile(join(home, "profiles.json"), "utf8")).active).toBe("all-claude");
    expect(JSON.parse(await readFile(join(home, "config.json"), "utf8"))).toEqual({
      roles: { builder: { model: "glm-5.3" } },
    });
    expect(await listFiles(home)).toEqual(["config.json", "profiles.json"]);
    expect(await listFiles(userHome)).toEqual([]);
    expect(await listFiles(repo)).toEqual([]);
  }, 60_000);
});

/** Start the MCP server, call each tool in order, and return each parsed JSON result. */
async function callMcpTools(
  env: NodeJS.ProcessEnv,
  cwd: string,
  calls: Array<{ name: string; arguments: Record<string, unknown> }>
): Promise<unknown[]> {
  const child = spawn(process.execPath, [TSX, MCP], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const results: unknown[] = [];
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("MCP calls timed out")), 30_000);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`MCP server exited early with code ${code}`));
      });
      const callNext = () => {
        const index = results.length;
        send({ jsonrpc: "2.0", id: 10 + index, method: "tools/call", params: calls[index] });
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line.length === 0) continue;
          const message = JSON.parse(line) as {
            id?: number;
            result?: { isError?: boolean; content?: Array<{ text: string }> };
          };
          if (message.id === 1) {
            send({ jsonrpc: "2.0", method: "notifications/initialized" });
            callNext();
          } else if (typeof message.id === "number" && message.id >= 10) {
            const text = message.result?.content?.[0]?.text ?? "null";
            if (message.result?.isError) {
              clearTimeout(timer);
              reject(new Error(`MCP tool error: ${text}`));
              return;
            }
            results.push(JSON.parse(text));
            if (results.length === calls.length) {
              clearTimeout(timer);
              resolve(results);
            } else {
              callNext();
            }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "config-roles-test", version: "0.0.0" },
        },
      });
    });
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGKILL");
  }
}
