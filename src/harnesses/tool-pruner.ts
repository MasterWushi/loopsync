import { z } from "zod";
import type { ToolPruningConfig } from "../adapters/detector.js";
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

export interface PruneToolsParams {
  task: ToolPruningTask;
  phase: ToolPruningPhase;
  config: ToolPruningConfig;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface PruneToolsResult {
  tools: string[];
  pruned: boolean;
  reason: string;
}

const routerResponseSchema = z.object({
  tools: z.array(z.string()),
});

const ROUTER_SYSTEM_PROMPT = [
  "You select the smallest useful tool subset for one coding task.",
  'Reply with JSON only, no markdown: {"tools": string[]}.',
  "Return only names from the supplied candidate list; never invent a name.",
  "Keep every candidate the task plausibly needs, including read, edit, build and test tools.",
  "Fewer tools is better when the task clearly does not need them.",
].join("\n");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fallback(
  candidateNames: string[],
  phase: ToolPruningPhase,
  reason: string
): PruneToolsResult {
  return {
    tools: finalTools(phase, candidateNames),
    pruned: false,
    reason: redactSecrets(reason),
  };
}

/** Core loopsync tools are never removed in work phase; plan/review get no core tools. */
function finalTools(phase: ToolPruningPhase, selected: readonly string[]): string[] {
  return phase === "work"
    ? [...new Set([...CORE_LOOPSYNC_TOOLS, ...selected])]
    : [...new Set(selected)];
}

/**
 * Narrow `harness.toolPruning.customTools` with one router request. Candidates are
 * always filtered to read-only tools in plan and review phases, before any router
 * call, so a router can never widen permissions.
 */
export async function pruneTools(params: PruneToolsParams): Promise<PruneToolsResult> {
  const { task, phase, config } = params;
  const candidates = config.customTools.filter(
    (tool) => phase === "work" || tool.readOnly
  );
  const candidateNames = candidates.map((tool) => tool.name);

  if (!config.enabled) {
    return fallback(candidateNames, phase, "tool pruning disabled");
  }
  if (candidateNames.length <= config.threshold) {
    return fallback(
      candidateNames,
      phase,
      `${candidateNames.length} candidate tools <= threshold ${config.threshold}`
    );
  }

  const apiKey = (params.env ?? process.env)[config.apiKeyEnv]?.trim();
  const missing = [
    !config.baseUrl ? "baseUrl" : null,
    !config.model ? "model" : null,
    !apiKey ? `env ${config.apiKeyEnv}` : null,
  ].filter((value): value is string => value !== null);
  if (!config.baseUrl || !config.model || !apiKey) {
    return fallback(
      candidateNames,
      phase,
      `tool router not configured: missing ${missing.join(", ")}`
    );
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
      return fallback(candidateNames, phase, "tool router response is not valid JSON");
    }
    const parsed = routerResponseSchema.safeParse(parsedContent);
    if (!parsed.success) {
      return fallback(candidateNames, phase, "tool router response failed validation");
    }

    const selectedNames = new Set(parsed.data.tools);
    const selected = candidateNames.filter((name) => selectedNames.has(name));
    if (selected.length === 0) {
      return fallback(candidateNames, phase, "tool router returned no usable tools");
    }
    return {
      tools: finalTools(phase, selected),
      pruned: true,
      reason: `tool router selected ${selected.length} of ${candidateNames.length} candidate tools`,
    };
  } catch (error) {
    return fallback(
      candidateNames,
      phase,
      `tool router request failed: ${redactSecrets(errorMessage(error))}`
    );
  }
}
