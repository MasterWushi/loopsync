import { describe, expect, it, vi } from "vitest";
import {
  toolPruningConfigSchema,
  type ToolPruningConfig,
  type CustomTool,
} from "../src/adapters/detector.js";
import { getHarness } from "../src/harnesses/index.js";
import { CORE_LOOPSYNC_TOOLS, pruneTools } from "../src/harnesses/tool-pruner.js";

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
    ...overrides,
  });
}

function makeTools(count: number, options: { readOnly?: boolean; offset?: number } = {}): CustomTool[] {
  const offset = options.offset ?? 0;
  return Array.from({ length: count }, (_, index) => ({
    name: `tool-${offset + index}`,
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
    });
  });
});

describe("pruneTools", () => {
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
    expect(result.tools).toEqual(expect.arrayContaining(["tool-0", "tool-14", ...CORE_LOOPSYNC_TOOLS]));
  });

  it("keeps only the router subset of candidates above the threshold", async () => {
    const { fn, requests } = makeFetch(() => ({ tools: ["tool-3", "tool-7"] }));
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
    expect(result.tools).toEqual([...CORE_LOOPSYNC_TOOLS, "tool-3", "tool-7"]);
    expect(result.tools).not.toContain("tool-0");
  });

  it("drops hallucinated tool names", async () => {
    const { fn } = makeFetch(() => ({ tools: ["tool-1", "ghost-tool"] }));
    const result = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({ customTools: makeTools(20) }),
      fetch: fn,
      env: ENV,
    });

    expect(result.tools).toContain("tool-1");
    expect(result.tools).not.toContain("ghost-tool");
    expect(result.pruned).toBe(true);
  });

  it("always keeps core loopsync tools in work phase", async () => {
    const { fn } = makeFetch(() => ({ tools: ["tool-1"] }));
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
      const customTools = [...makeTools(10, { readOnly: false }), ...makeTools(10, { readOnly: true, offset: 10 })];
      const { fn } = makeFetch(() => ({ tools: ["tool-0", "tool-15"] }));
      const result = await pruneTools({
        task: TASK,
        phase,
        config: makeConfig({ threshold: 5, customTools }),
        fetch: fn,
        env: ENV,
      });

      expect(result.tools).toEqual(["tool-15"]);
      expect(result.tools).not.toContain("tool-0");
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
    expect(result.tools).toEqual(expect.arrayContaining(["tool-0", "tool-19"]));
    expect(result.reason).toContain("router down");
  });

  it("passes pruned tools to the Claude harness allowlist without duplicates", async () => {
    const { fn } = makeFetch(() => ({ tools: ["Bash(npm test:*)", "tool-2"] }));
    const pruned = await pruneTools({
      task: TASK,
      phase: "work",
      config: makeConfig({
        customTools: [
          { name: "Bash(npm test:*)", description: "run tests", readOnly: false },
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
    });
    const allowedIndex = args.indexOf("--allowedTools");
    expect(allowedIndex).toBeGreaterThanOrEqual(0);
    const allowed = args[allowedIndex + 1]!.split(",");
    expect(allowed).toContain("Bash(npm test:*)");
    expect(allowed).toContain("tool-2");
    expect(allowed).toContain("Edit");
    for (const core of CORE_LOOPSYNC_TOOLS) {
      expect(allowed.filter((tool) => tool === core)).toHaveLength(1);
    }
  });
});
