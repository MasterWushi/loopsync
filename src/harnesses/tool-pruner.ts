import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  mcpServerSchema,
  type CustomTool,
  type McpServerDefinition,
  type ToolPruningConfig,
} from "../adapters/detector.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { requestChatCompletionContent } from "../verify/chat-completion.js";
import { CORE_LOOPSYNC_TOOLS } from "./claude.js";

export { CORE_LOOPSYNC_TOOLS };

export type ToolPruningPhase = "plan" | "work" | "review";

export interface ToolPruningTask {
  id: string;
  title: string;
  description?: string;
}

export type McpServerMap = Record<string, McpServerDefinition>;

export interface PruneToolsParams {
  task: ToolPruningTask;
  phase: ToolPruningPhase;
  config: ToolPruningConfig;
  /** Worker working directory; `.mcp.json` is read from here when set. */
  cwd?: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface PruneToolsResult {
  tools: string[];
  /** Definitions for the servers of the selected custom tools only. */
  servers: McpServerMap;
  pruned: boolean;
  reason: string;
  warnings: string[];
}

const routerResponseSchema = z.object({
  tools: z.array(z.string()),
});

const mcpFileSchema = z.object({
  mcpServers: z.record(z.string(), mcpServerSchema).default({}),
});

const ROUTER_SYSTEM_PROMPT = [
  "You select the smallest useful tool subset for one coding task.",
  'Reply with JSON only, no markdown: {"tools": string[]}.',
  "Return only names from the supplied candidate list; never invent a name.",
  "Keep every candidate the task plausibly needs, including read, edit, build and test tools.",
  "Fewer tools is better when the task clearly does not need them.",
].join("\n");

const MCP_TOOL_PREFIX = "mcp__";
const RESERVED_SERVER_NAME = "loopsync";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Server of a Claude tool name `mcp__<server>__<tool>`: the text between the prefix and
 * the first `__` after it. Returns undefined when the name is not MCP-shaped.
 */
export function serverFromToolName(name: string): string | undefined {
  if (!name.startsWith(MCP_TOOL_PREFIX)) {
    return undefined;
  }
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const end = rest.indexOf("__");
  return end > 0 ? rest.slice(0, end) : undefined;
}

/** Core loopsync tools are never removed in work phase; plan/review get no core tools. */
function finalTools(phase: ToolPruningPhase, selected: readonly string[]): string[] {
  return phase === "work"
    ? [...new Set([...CORE_LOOPSYNC_TOOLS, ...selected])]
    : [...new Set(selected)];
}

interface Selection {
  tools: CustomTool[];
  pruned: boolean;
  reason: string;
}

/**
 * Merge MCP server definitions from `.mcp.json` and `harness.toolPruning.mcpServers`.
 * The config wins per server name. `loopsync` is reserved for loopsync's own entry.
 */
async function loadServerDefinitions(
  config: ToolPruningConfig,
  cwd: string | undefined,
  warnings: string[]
): Promise<McpServerMap> {
  const definitions: McpServerMap = {};
  if (cwd) {
    const path = join(cwd, ".mcp.json");
    let raw: string | undefined;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      warnings.push(`no readable .mcp.json at ${path}`);
    }
    if (raw !== undefined) {
      let fileServers: Record<string, McpServerDefinition> = {};
      try {
        const parsed = mcpFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          fileServers = parsed.data.mcpServers;
        } else {
          warnings.push(`invalid .mcp.json at ${path}; no servers loaded`);
        }
      } catch (error) {
        warnings.push(`invalid .mcp.json at ${path}: ${errorMessage(error)}`);
      }
      for (const [name, definition] of Object.entries(fileServers)) {
        if (name === RESERVED_SERVER_NAME) {
          warnings.push(`ignored .mcp.json server "${RESERVED_SERVER_NAME}": the name is reserved`);
          continue;
        }
        definitions[name] = definition;
      }
    }
  }
  for (const [name, definition] of Object.entries(config.mcpServers)) {
    if (name === RESERVED_SERVER_NAME) {
      warnings.push(
        `ignored harness.toolPruning.mcpServers entry "${RESERVED_SERVER_NAME}": the name is reserved`
      );
      continue;
    }
    definitions[name] = definition;
  }
  return definitions;
}

/**
 * Keep only tools whose MCP server has a definition. A worker cannot reach the others,
 * so they are dropped from both the allowlist and the server map.
 */
function resolveSelectedTools(
  selected: readonly CustomTool[],
  definitions: McpServerMap,
  warnings: string[]
): { tools: string[]; servers: McpServerMap } {
  const tools: string[] = [];
  const servers: McpServerMap = {};
  for (const tool of selected) {
    const server = tool.server ?? serverFromToolName(tool.name);
    if (!server) {
      warnings.push(
        `skipped tool "${tool.name}": cannot resolve its MCP server; set customTools[].server`
      );
      continue;
    }
    if (server === RESERVED_SERVER_NAME) {
      // loopsync's own server entry is always written, so these tools stay reachable.
      tools.push(tool.name);
      continue;
    }
    const definition = definitions[server];
    if (!definition) {
      warnings.push(
        `skipped tool "${tool.name}": no definition for MCP server "${server}"`
      );
      continue;
    }
    tools.push(tool.name);
    servers[server] = definition;
  }
  return { tools, servers };
}

async function selectCandidates(
  params: PruneToolsParams,
  candidates: CustomTool[],
  candidateNames: string[]
): Promise<Selection> {
  const { task, phase, config } = params;
  if (candidateNames.length <= config.threshold) {
    return {
      tools: candidates,
      pruned: false,
      reason: `${candidateNames.length} candidate tools <= threshold ${config.threshold}`,
    };
  }

  const apiKey = (params.env ?? process.env)[config.apiKeyEnv]?.trim();
  const missing = [
    !config.baseUrl ? "baseUrl" : null,
    !config.model ? "model" : null,
    !apiKey ? `env ${config.apiKeyEnv}` : null,
  ].filter((value): value is string => value !== null);
  if (!config.baseUrl || !config.model || !apiKey) {
    return {
      tools: candidates,
      pruned: false,
      reason: `tool router not configured: missing ${missing.join(", ")}`,
    };
  }

  try {
    const content = await requestChatCompletionContent({
      baseUrl: config.baseUrl,
      apiKey,
      model: config.model,
      timeoutMs: config.timeoutMs,
      fetchFn: params.fetch ?? fetch,
      timeoutMessage: `tool router request timed out after ${config.timeoutMs}ms`,
      messages: [
        { role: "system", content: ROUTER_SYSTEM_PROMPT },
        {
          role: "user",
          content: JSON.stringify({
            task: {
              id: task.id,
              title: task.title,
              ...(task.description ? { description: task.description } : {}),
            },
            phase,
            candidates: candidates.map((tool) => ({
              name: tool.name,
              description: tool.description,
              readOnly: tool.readOnly,
            })),
          }),
        },
      ],
    });

    let parsedContent: unknown;
    try {
      parsedContent = JSON.parse(content);
    } catch {
      return {
        tools: candidates,
        pruned: false,
        reason: "tool router response is not valid JSON",
      };
    }
    const parsed = routerResponseSchema.safeParse(parsedContent);
    if (!parsed.success) {
      return {
        tools: candidates,
        pruned: false,
        reason: "tool router response failed validation",
      };
    }

    const selectedNames = new Set(parsed.data.tools);
    const selected = candidates.filter((tool) => selectedNames.has(tool.name));
    if (selected.length === 0) {
      return {
        tools: candidates,
        pruned: false,
        reason: "tool router returned no usable tools",
      };
    }
    return {
      tools: selected,
      pruned: true,
      reason: `tool router selected ${selected.length} of ${candidateNames.length} candidate tools`,
    };
  } catch (error) {
    return {
      tools: candidates,
      pruned: false,
      reason: `tool router request failed: ${redactSecrets(errorMessage(error))}`,
    };
  }
}

/**
 * Narrow `harness.toolPruning.customTools` with one router request. Candidates are
 * always filtered to read-only tools in plan and review phases, before any router
 * call, so a router can never widen permissions. Only the MCP servers of the selected
 * tools are returned for the harness config.
 */
export async function pruneTools(params: PruneToolsParams): Promise<PruneToolsResult> {
  const { phase, config } = params;
  const candidates = config.customTools.filter(
    (tool) => phase === "work" || tool.readOnly
  );
  const candidateNames = candidates.map((tool) => tool.name);

  if (!config.enabled) {
    return {
      tools: finalTools(phase, []),
      servers: {},
      pruned: false,
      reason: redactSecrets("tool pruning disabled"),
      warnings: [],
    };
  }

  const selection = await selectCandidates(params, candidates, candidateNames);
  const warnings: string[] = [];
  const definitions =
    selection.tools.length > 0
      ? await loadServerDefinitions(config, params.cwd, warnings)
      : {};
  const resolved = resolveSelectedTools(selection.tools, definitions, warnings);
  return {
    tools: finalTools(phase, resolved.tools),
    servers: resolved.servers,
    pruned: selection.pruned,
    reason: redactSecrets(selection.reason),
    warnings: warnings.map(redactSecrets),
  };
}
