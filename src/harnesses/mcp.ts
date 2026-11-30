import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HarnessName } from "./types.js";

/** A stdio MCP server definition in the Claude Code config shape. */
export interface StdioMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Claude-style MCP server definitions keyed by server name. `loopsync` is reserved. */
export type McpServerDefinitions = Record<string, Record<string, unknown>>;

export interface ConvertedMcpServers {
  servers: Record<string, StdioMcpServer>;
  /** Servers that are not stdio servers (for example url servers) and were skipped. */
  skipped: string[];
}

export interface CodexMcpConfig {
  /** `-c` override args. Env values travel separately, never in these args. */
  args: string[];
  /** Values Codex forwards from its own environment to the MCP server processes. */
  env: Record<string, string>;
}

const LOOPSYNC_SERVER_NAME = "loopsync";
const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;
const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** JSON string encoding is also a valid TOML basic string. */
function quoted(value: string): string {
  return JSON.stringify(value) ?? '""';
}

function tomlKey(key: string): string {
  return TOML_BARE_KEY.test(key) ? key : quoted(key);
}

function tomlStringArray(values: readonly string[]): string {
  return `[${values.map(quoted).join(", ")}]`;
}

function tomlInlineTable(values: Record<string, string>): string {
  const entries = Object.entries(values).map(([key, value]) => `${tomlKey(key)} = ${quoted(value)}`);
  return `{ ${entries.join(", ")} }`;
}

/** Quote a shell token only when it contains characters a POSIX shell would split. */
function shellToken(token: string): string {
  return SHELL_SAFE_TOKEN.test(token) ? token : quoted(token);
}

/**
 * Start the MCP server from this same loopsync build when it exists (works without a global
 * install); fall back to `loopsync-mcp` on PATH (for example when run from source with tsx).
 */
export function defaultMcpServerCommand(): { command: string; args: string[] } {
  const builtServer = fileURLToPath(new URL("../bin/loopsync-mcp.js", import.meta.url));
  if (existsSync(builtServer)) {
    return { command: process.execPath, args: [builtServer] };
  }
  return { command: "loopsync-mcp", args: [] };
}

/**
 * Command that runs the loopsync CLI `verify` from this same build. Workers on harnesses with
 * no per-launch MCP config (Pi) run it in their shell. Same dev/built resolution as the MCP
 * server, and the same cwd semantics: `verify` reads the run from the working directory.
 */
export function loopsyncCliVerifyCommand(): string {
  const builtCli = fileURLToPath(new URL("../bin/loopsync.js", import.meta.url));
  const argv = existsSync(builtCli) ? [process.execPath, builtCli] : ["loopsync"];
  argv.push("verify");
  return argv.map(shellToken).join(" ");
}

function toStdioServer(definition: Record<string, unknown>): StdioMcpServer | undefined {
  const command = definition.command;
  if (typeof command !== "string" || command.length === 0) {
    return undefined;
  }
  const rawArgs = definition.args;
  if (rawArgs !== undefined && (!Array.isArray(rawArgs) || !rawArgs.every((arg) => typeof arg === "string"))) {
    return undefined;
  }
  const rawEnv = definition.env;
  if (
    rawEnv !== undefined &&
    (typeof rawEnv !== "object" ||
      rawEnv === null ||
      Array.isArray(rawEnv) ||
      !Object.values(rawEnv).every((value) => typeof value === "string"))
  ) {
    return undefined;
  }
  return {
    command,
    args: rawArgs === undefined ? [] : [...rawArgs],
    ...(rawEnv === undefined ? {} : { env: { ...(rawEnv as Record<string, string>) } }),
  };
}

/**
 * Convert Claude-style definitions to stdio server definitions for Codex and OpenCode.
 * `loopsync` always wins over an extra server of the same name. Definitions without a string
 * `command` (url/SSE servers) or with non-string `args`/`env` cannot be expressed as a stdio
 * server on these harnesses and are skipped; Claude still receives them unchanged.
 */
export function convertMcpServers(extraServers?: McpServerDefinitions): ConvertedMcpServers {
  const servers: Record<string, StdioMcpServer> = {};
  const skipped: string[] = [];
  for (const [name, definition] of Object.entries(extraServers ?? {})) {
    if (name === LOOPSYNC_SERVER_NAME) {
      continue;
    }
    const server = toStdioServer(definition);
    if (server) {
      servers[name] = server;
    } else {
      skipped.push(name);
    }
  }
  servers[LOOPSYNC_SERVER_NAME] = defaultMcpServerCommand();
  return { servers, skipped };
}

/**
 * Build `codex exec -c` overrides for stdio MCP servers.
 *
 * Env values never go into argv: Codex `env_vars = ["KEY", ...]` forwards the named
 * variables from the Codex process environment, so the harness supplies the values in its
 * spawn env. Codex forwards by name only, so two servers cannot see different values for the
 * same key. If that collision happens, the later server falls back to an inline `.env` table
 * and keeps its values in argv; that is the one case where a server's env is not private.
 */
export function codexMcpConfig(servers: Record<string, StdioMcpServer>): CodexMcpConfig {
  const args: string[] = [];
  const env: Record<string, string> = {};
  const forwarded = new Map<string, string>();
  for (const [name, server] of Object.entries(servers)) {
    const prefix = `mcp_servers.${tomlKey(name)}`;
    args.push("-c", `${prefix}.command=${quoted(server.command)}`);
    args.push("-c", `${prefix}.args=${tomlStringArray(server.args)}`);
    const serverEnv = Object.entries(server.env ?? {});
    if (serverEnv.length === 0) {
      continue;
    }
    const conflict = serverEnv.some(
      ([key, value]) => forwarded.has(key) && forwarded.get(key) !== value
    );
    if (conflict) {
      args.push("-c", `${prefix}.env=${tomlInlineTable(server.env ?? {})}`);
      continue;
    }
    for (const [key, value] of serverEnv) {
      forwarded.set(key, value);
      env[key] = value;
    }
    args.push("-c", `${prefix}.env_vars=${tomlStringArray(serverEnv.map(([key]) => key))}`);
  }
  return { args, env };
}

/** Inline `OPENCODE_CONFIG_CONTENT` JSON for stdio MCP servers, merged over the user config. */
export function opencodeConfigContent(extraServers?: McpServerDefinitions): string {
  const { servers } = convertMcpServers(extraServers);
  const mcp: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(servers)) {
    mcp[name] = {
      type: "local",
      command: [server.command, ...server.args],
      enabled: true,
      ...(server.env ? { environment: server.env } : {}),
    };
  }
  return JSON.stringify({ mcp }) ?? "{}";
}

/**
 * The one worker rule line that says how to verify. It stays in the cache-stable prompt
 * prefix: it contains no run ids or timestamps. Harnesses that launch with loopsync's MCP
 * server use the `verify` tool; Pi reads MCP only from config files, so it runs the CLI.
 */
export function workerVerifyRule(harness: HarnessName): string {
  if (harness === "pi") {
    return `- To run the project's checks, run \`${loopsyncCliVerifyCommand()}\` in your shell (no arguments).`;
  }
  return "- To run the project's checks, call the loopsync `verify` MCP tool (no arguments). Shell commands may be denied.";
}
