#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { actions } from "../actions/registry.js";
import { resolveRepoRoot } from "../git/worktree.js";
import { MCP_SERVER_INSTRUCTIONS } from "./mcp-instructions.js";

const VERSION = "0.1.0";

function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const server = new McpServer(
    { name: "loopsync", version: VERSION },
    { instructions: MCP_SERVER_INSTRUCTIONS }
  );
  const repoRoot = process.env.LOOPSYNC_REPO_ROOT || (await resolveRepoRoot(process.cwd()));

  for (const action of actions) {
    const schema = action.inputSchema as z.ZodObject<z.ZodRawShape>;
    server.registerTool(
      action.name,
      {
        description: action.description,
        inputSchema: schema.shape,
      },
      async (args: Record<string, unknown>) => {
        try {
          const parsed = action.inputSchema.parse(args ?? {});
          const result = await action.handler(parsed, { repoRoot, cwd: process.cwd() });
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result ?? null, null, 2) }],
          };
        } catch (error) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `loopsync ${action.name} failed: ${errorMessage(error)}`,
              },
            ],
          };
        }
      }
    );
  }

  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(`loopsync-mcp: ${errorMessage(error)}`);
  process.exitCode = 1;
});
