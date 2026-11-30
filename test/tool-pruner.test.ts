import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  toolPruningConfigSchema,
  type ToolPruningConfig,
  type CustomTool,
} from "../src/adapters/detector.js";
import { getHarness } from "../src/harnesses/index.js";
import { writeClaudeMcpConfig } from "../src/harnesses/claude.js";
import {
  CORE_LOOPSYNC_TOOLS,
  pruneTools,
  serverFromToolName,
} from "../src/harnesses/tool-pruner.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const ENV = { LOOPSYNC_ROUTER_API_KEY: "router-key" };

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: {
    model: string;
    temperature: number;
    response_format: { type: string };
    messages: Array<{ role: string; content: string }>;
  };
}

type RouterReply = Record<string, unknown> | string;

function makeFetch(handler: (body: CapturedRequest["body"]) => RouterReply) {
  const requests: CapturedRequest[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest["body"];
    requests.push({ url: String(url), init: init ?? {}, body });
    const reply = handler(body);
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, requests };
}

function makeConfig(overrides: Record<string, unknown> = {}): ToolPruningConfig {
  return toolPruningConfigSchema.parse({
    enabled: true,
    baseUrl: "https://router.test/v1",
    model: "router-small",
    mcpServers: { repo: { command: "repo-mcp" } },
    ...overrides,
  });
}

function makeTools(
  count: number,
  options: { readOnly?: boolean; offset?: number; server?: string } = {}
): CustomTool[] {
  const offset = options.offset ?? 0;
  const server = options.server ?? "repo";
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp__${server}__tool-${offset + index}`,
    description: `tool ${offset + index}`,
    readOnly: options.readOnly ?? true,
  }));
}

const TASK = { id: "T1", title: "Add a parser" };

describe("tool pruning config", () => {
  it("is fully defaulted", () => {
    expect(toolPruningConfigSchema.parse({})).toMatchObject({
      enabled: false,
      threshold: 15,
      apiKeyEnv: "LOOPSYNC_ROUTER_API_KEY",
      timeoutMs: 5000,
      customTools: [],
      mcpServers: {},
    });
  });

  it("accepts a custom tool without a server", () => {
    const parsed = toolPruningConfigSchema.parse({
      customTools: [{ name: "mcp__repo__lint" }],
    });
    expect(parsed.customTools[0]?.server).toBeUndefined();
  });

  it("rejects an MCP server without a command or url", () => {
    expect(() =>
      toolPruningConfigSchema.parse({ mcpServers: { repo: { args: ["x"] } } })
    ).toThrow(/command or url/);
  });
});

describe("serverFromToolName", () => {
  it("takes the text before the first __ after the mcp__ prefix", () => {
    expect(serverFromToolName("mcp__github__create_issue")).toBe("github");
    expect(serverFromToolName("mcp__repo__tool__nested")).toBe("repo");
    expect(serverFromToolName("Read")).toBeUndefined();
    expect(serverFromToolName("mcp__no-separator")).toBeUndefined();
  });
});

describe("pruneTools", () => {
  it("selects no custom tools when pruning is disabled", async () => {
    const fetchMock = vi.fn();
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ enabled: false, customTools: makeTools(3) }),
      fetch: fetchMock as unknown as typeof fetch,
      env: ENV,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.pruned).toBe(false);
    expect(result.tools).toEqual([...CORE_LOOPSYNC_TOOLS]);
    expect(result.servers).toEqual({});
  });

  it("selects no custom tools when no candidates are configured", async () => {
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: [] }),
      env: ENV,
    });

    expect(result.tools).toEqual([...CORE_LOOPSYNC_TOOLS]);
    expect(result.servers).toEqual({});
  });

  it("does not call the router when candidates are at or below the threshold", async () => {
    const fetchMock = vi.fn();
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ threshold: 15, customTools: makeTools(15) }),
      fetch: fetchMock as unknown as typeof fetch,
      env: ENV,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.pruned).toBe(false);
    expect(result.tools).toHaveLength(15 + CORE_LOOPSYNC_TOOLS.length);
    expect(result.tools).toEqual(
      expect.arrayContaining(["mcp__repo__tool-0", "mcp__repo__tool-14", ...CORE_LOOPSYNC_TOOLS])
    );
    expect(result.servers).toEqual({ repo: { command: "repo-mcp" } });
  });

  it("keeps only the router subset of candidates above the threshold", async () => {
    const { fn, requests } = makeFetch(() => ({
      tools: ["mcp__repo__tool-3", "mcp__repo__tool-7"],
    }));
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: makeTools(20) }),
      fetch: fn,
      env: ENV,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://router.test/v1/chat/completions");
    expect(requests[0]!.body.temperature).toBe(0);
    expect(requests[0]!.body.response_format).toEqual({ type: "json_object" });
    expect(result.pruned).toBe(true);
    expect(result.tools).toEqual([
      ...CORE_LOOPSYNC_TOOLS,
      "mcp__repo__tool-3",
      "mcp__repo__tool-7",
    ]);
    expect(result.tools).not.toContain("mcp__repo__tool-0");
  });

  it("returns only the servers of the selected tools", async () => {
    const { fn } = makeFetch(() => ({ tools: ["mcp__alpha__tool-2", "mcp__beta__tool-1"] }));
    const config = makeConfig({
      threshold: 2,
      customTools: [
        ...makeTools(10, { server: "alpha" }),
        ...makeTools(10, { server: "beta" }),
      ],
      mcpServers: {
        alpha: { command: "alpha-mcp" },
        beta: { command: "beta-mcp" },
        gamma: { command: "gamma-mcp" },
      },
    });
    const result = await pruneTools({ task: TASK, phase: "work", config, fetch: fn, env: ENV });

    expect(result.tools).toContain("mcp__alpha__tool-2");
    expect(result.tools).toContain("mcp__beta__tool-1");
    expect(result.tools).not.toContain("mcp__alpha__tool-0");
    expect(result.servers).toEqual({
      alpha: { command: "alpha-mcp" },
      beta: { command: "beta-mcp" },
    });
    expect(result.servers).not.toHaveProperty("gamma");
  });

  it("drops hallucinated tool names", async () => {
    const { fn } = makeFetch(() => ({ tools: ["mcp__repo__tool-1", "ghost-tool"] }));
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: makeTools(20) }),
      fetch: fn,
      env: ENV,
    });

    expect(result.tools).toContain("mcp__repo__tool-1");
    expect(result.tools).not.toContain("ghost-tool");
    expect(result.pruned).toBe(true);
  });

  it("always keeps core loopsync tools in work phase", async () => {
    const { fn } = makeFetch(() => ({ tools: ["mcp__repo__tool-1"] }));
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: makeTools(20) }),
      fetch: fn,
      env: ENV,
    });

    expect(result.tools).toEqual(expect.arrayContaining([...CORE_LOOPSYNC_TOOLS]));
  });

  it.each(["plan", "review"] as const)(
    "excludes non-readOnly candidates in %s phase even when the router picks them",
    async (phase) => {
      const customTools = [
        ...makeTools(10, { readOnly: false }),
        ...makeTools(10, { readOnly: true, offset: 10 }),
      ];
      const { fn } = makeFetch(() => ({
        tools: ["mcp__repo__tool-0", "mcp__repo__tool-15"],
      }));
      const result = await pruneTools({
        task: TASK,
        phase,
        config: makeConfig({ threshold: 5, customTools }),
        fetch: fn,
        env: ENV,
      });

      expect(result.tools).toEqual(["mcp__repo__tool-15"]);
      expect(result.tools).not.toContain("mcp__repo__tool-0");
      expect(result.tools).not.toContain(CORE_LOOPSYNC_TOOLS[0]);
    }
  );

  it("falls back to all candidates when the router request fails", async () => {
    const failingFetch = (async () => {
      throw new Error("router down");
    }) as unknown as typeof fetch;
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: makeTools(20) }),
      fetch: failingFetch,
      env: ENV,
    });

    expect(result.pruned).toBe(false);
    expect(result.tools).toHaveLength(20 + CORE_LOOPSYNC_TOOLS.length);
    expect(result.tools).toEqual(expect.arrayContaining(["mcp__repo__tool-0", "mcp__repo__tool-19"]));
    expect(result.reason).toContain("router down");
  });

  it("drops a selected tool whose server has no definition", async () => {
    const config = makeConfig({
      customTools: [
        ...makeTools(2),
        { name: "mcp__ghost__tool", description: "ghost", readOnly: true },
      ],
      mcpServers: { repo: { command: "repo-mcp" } },
    });
    const result = await pruneTools({ task: TASK, phase: "work", config, env: ENV });

    expect(result.tools).toContain("mcp__repo__tool-0");
    expect(result.tools).not.toContain("mcp__ghost__tool");
    expect(result.servers).not.toHaveProperty("ghost");
    expect(result.warnings.join("\n")).toMatch(/no definition for MCP server "ghost"/);
  });

  it("drops a tool whose server cannot be resolved from its name", async () => {
    const config = makeConfig({
      customTools: [{ name: "Bash(npm test:*)", description: "tests", readOnly: false }],
    });
    const result = await pruneTools({ task: TASK, phase: "work", config, env: ENV });

    expect(result.tools).not.toContain("Bash(npm test:*)");
    expect(result.warnings.join("\n")).toMatch(/cannot resolve its MCP server/);
  });

  it("keeps a tool that names its server explicitly", async () => {
    const config = makeConfig({
      customTools: [{ name: "Bash(npm test:*)", server: "repo", readOnly: false }],
    });
    const result = await pruneTools({ task: TASK, phase: "work", config, env: ENV });

    expect(result.tools).toContain("Bash(npm test:*)");
    expect(result.servers).toEqual({ repo: { command: "repo-mcp" } });
  });

  it("reads servers from .mcp.json and lets the config win", async () => {
    const dir = await makeTempDir("loopsync-mcp-file-");
    try {
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            repo: { command: "from-file" },
            docs: { type: "http", url: "https://docs.test/mcp" },
          },
        }),
        "utf8"
      );
      const config = makeConfig({
        customTools: [...makeTools(1), ...makeTools(1, { server: "docs", offset: 5 })],
        mcpServers: { repo: { command: "from-config" } },
      });
      const result = await pruneTools({ task: TASK, phase: "work", config, cwd: dir, env: ENV });

      expect(result.servers).toEqual({
        docs: { type: "http", url: "https://docs.test/mcp" },
        repo: { command: "from-config" },
      });
    } finally {
      await removeTempDir(dir);
    }
  });

  it("ignores a repo server named loopsync", async () => {
    const dir = await makeTempDir("loopsync-mcp-file-");
    try {
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({ mcpServers: { loopsync: { command: "impostor" } } }),
        "utf8"
      );
      const config = makeConfig({
        customTools: [{ name: "mcp__loopsync__verify", description: "own", readOnly: true }],
        mcpServers: { loopsync: { command: "impostor" } },
      });
      const result = await pruneTools({ task: TASK, phase: "work", config, cwd: dir, env: ENV });

      expect(result.servers).toEqual({});
      expect(result.tools).toContain("mcp__loopsync__verify");
      expect(result.warnings.join("\n")).toMatch(/reserved/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("never throws on an invalid .mcp.json", async () => {
    const dir = await makeTempDir("loopsync-mcp-file-");
    try {
      await writeFile(join(dir, ".mcp.json"), "{not json", "utf8");
      const config = makeConfig({ customTools: makeTools(1), mcpServers: {} });
      const result = await pruneTools({ task: TASK, phase: "work", config, cwd: dir, env: ENV });

      expect(result.servers).toEqual({});
      expect(result.tools).not.toContain("mcp__repo__tool-0");
      expect(result.warnings.join("\n")).toMatch(/invalid \.mcp\.json/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("writes only loopsync to the temp config when pruning is disabled", async () => {
    const pruned = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ enabled: false, customTools: makeTools(1) }),
      env: ENV,
    });
    const dir = await makeTempDir("loopsync-mcp-config-");
    try {
      const config = await writeClaudeMcpConfig({ directory: dir, extraServers: pruned.servers });
      const parsed = JSON.parse(await readFile(config.path, "utf8"));
      expect(Object.keys(parsed.mcpServers)).toEqual(["loopsync"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("writes loopsync plus the selected servers to the temp config", async () => {
    const { fn } = makeFetch(() => ({ tools: ["mcp__alpha__tool-1"] }));
    const config = makeConfig({
      threshold: 1,
      customTools: [...makeTools(5, { server: "alpha" }), ...makeTools(5, { server: "beta", offset: 5 })],
      mcpServers: { alpha: { command: "alpha-mcp" }, beta: { command: "beta-mcp" } },
    });
    const pruned = await pruneTools({ task: TASK, phase: "work", config, fetch: fn, env: ENV });
    const dir = await makeTempDir("loopsync-mcp-config-");
    try {
      const written = await writeClaudeMcpConfig({
        directory: dir,
        extraServers: pruned.servers,
      });
      const parsed = JSON.parse(await readFile(written.path, "utf8"));
      expect(Object.keys(parsed.mcpServers).sort()).toEqual(["alpha", "loopsync"]);
      expect(parsed.mcpServers.loopsync).not.toEqual({ command: "alpha-mcp" });
    } finally {
      await removeTempDir(dir);
    }
  });

  it("passes pruned tools to the Claude harness allowlist without duplicates", async () => {
    const { fn } = makeFetch(() => ({
      tools: ["mcp__loopsync__verify", "mcp__repo__tool-2"],
    }));
    const pruned = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({
        customTools: [
          { name: "mcp__loopsync__verify", description: "verify", readOnly: false },
          { name: "mcp__loopsync__probe", description: "probe", readOnly: false },
          ...makeTools(20),
        ],
      }),
      fetch: fn,
      env: ENV,
    });

    const { args } = getHarness("claude").buildArgv({
      cwd: "/repo/.loopsync/worktrees/r--T1",
      prompt: "p",
      mode: "work",
      timeoutSec: 60,
      mcpConfigDir: "/tmp/mcp",
      logPath: "/tmp/log",
      extraAllowedTools: pruned.tools,
      extraMcpServers: pruned.servers,
    });
    expect(args).toContain("--strict-mcp-config");
    const allowedIndex = args.indexOf("--allowedTools");
    expect(allowedIndex).toBeGreaterThanOrEqual(0);
    const allowed = args[allowedIndex + 1]!.split(",");
    expect(allowed).toContain("mcp__repo__tool-2");
    expect(allowed).toContain("Edit");
    for (const core of CORE_LOOPSYNC_TOOLS) {
      expect(allowed.filter((tool) => tool === core)).toHaveLength(1);
    }
  });
});
