#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { actions } from "../actions/registry.js";
import { invokeAction } from "../actions/define-action.js";
import { maybeStartBackgroundUpdate } from "../actions/update.js";
import { resolveRepoRoot } from "../git/worktree.js";
import { VERSION } from "../version.js";
import { MCP_SERVER_INSTRUCTIONS } from "./mcp-instructions.js";
import { formatMcpResult } from "./mcp-result.js";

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
          const result = await invokeAction(
            action,
            parsed,
            { repoRoot, cwd: process.cwd() },
            "mcp"
          );
          return {
            content: [{ type: "text" as const, text: formatMcpResult(result) }],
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
  // Never awaited: the daily check must not delay the server handshake.
  void maybeStartBackgroundUpdate({
    cliPath: fileURLToPath(new URL("./loopsync.js", import.meta.url)),
  });
}

main().catch((error: unknown) => {
  console.error(`loopsync-mcp: ${errorMessage(error)}`);
  process.exitCode = 1;
});
