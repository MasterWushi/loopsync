import { existsSync } from "node:fs";
import { join } from "node:path";
import { updateHome } from "../update/state.js";
import { PI_CAPABILITIES } from "./capabilities.js";
import { launchHarness } from "./launch.js";
import { bundledSkillsRoot } from "./skills.js";
import type { Harness, HarnessCommand, HarnessLaunchOptions } from "./types.js";

export interface PiLaunchOptions {
  prompt: string;
  mode: "plan" | "work";
  model?: string;
  /** Provider to search for `--model` (`--provider <name>`); needs a model. */
  provider?: string;
  /** Reasoning effort for `--thinking`; absent leaves the Pi default. */
  reasoningEffort?: string;
  inheritUserSettings?: boolean;
  /** Path of the `pi-opencode-go-cache` extension, loaded with `-e` (isolated mode only). */
  extensionPath?: string;
  /** Path of the bundled `loopsync-loop` skill, loaded with `--skill` (isolated mode only). */
  skillPath?: string;
}

/** Name of the Pi extension that keeps OpenCode Go prompt caching working. */
export const PI_CACHE_EXTENSION = "pi-opencode-go-cache";

/** loopsync's own Pi agent dir: `<loopsync home>/pi-agent`. Never `~/.pi/agent`. */
export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(updateHome(env), "pi-agent");
}

/**
 * Find the `pi-opencode-go-cache` extension under the loopsync Pi agent dir, or undefined.
 * Checks `extensions/<name>` (file or directory), `extensions/<name>.ts`, and `.js`.
 */
export function resolvePiCacheExtension(agentDir: string = piAgentDir()): string | undefined {
  const base = join(agentDir, "extensions", PI_CACHE_EXTENSION);
  return [base, `${base}.ts`, `${base}.js`].find((path) => existsSync(path));
}

/** The bundled `loopsync-loop` skill directory, or undefined when it is not shipped. */
export function resolvePiLoopSkill(): string | undefined {
  const path = join(bundledSkillsRoot(), "loopsync-loop");
  return existsSync(join(path, "SKILL.md")) ? path : undefined;
}

/**
 * Exact argv for headless Pi.
 * `pi --help` documents `-p/--print` (non-interactive), `--mode json` (JSON output),
 * `--no-session` (ephemeral), and `--model <pattern>`. Pi has no dedicated read-only
 * sandbox flag; plan mode enables only the `read` built-in tool through the `--tools`
 * allowlist, so edit/write/bash cannot run.
 *
 * Isolation from the user's personal Pi settings (flags verified against the installed Pi CLI).
 *
 * Can isolate:
 * - `--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-themes`: skip the user's
 *   installed extensions, skills, prompt templates, and themes.
 * - `--no-context-files`: skip AGENTS.md/CLAUDE.md discovery; the worker prompt already embeds
 *   AGENTS.md.
 * - `--no-mcp`: skip the user's MCP servers.
 * - `PI_CODING_AGENT_DIR=<loopsync home>/pi-agent` replaces `~/.pi/agent`, so the user's Pi
 *   settings and auth do not load; `PI_CODING_AGENT_SESSION_DIR` keeps sessions in the worktree.
 * - After `--no-extensions`, `-e` loads only `pi-opencode-go-cache` (when installed under the
 *   loopsync Pi agent dir); after `--no-skills`, `--skill` loads only the bundled `loopsync-loop`.
 *
 * Plan mode uses the built-in `read` tool, so it does not depend on any extension.
 *
 * Pi reads MCP servers only from its agent dir `mcp.json` and a trusted project `.pi/mcp.json`,
 * and `--no-mcp` disables them, so this harness cannot add loopsync's server per launch and
 * never writes MCP files. Workers do not run checks themselves on any harness; loopsync's
 * Tier 1 gate verifies after each worker exits.
 */
export function buildPiArgv(options: PiLaunchOptions): string[] {
  const isolate = options.inheritUserSettings !== true;
  const args = ["-p", "--mode", "json", "--no-session"];
  if (isolate) {
    args.push("--no-extensions");
    if (options.extensionPath) {
      args.push("-e", options.extensionPath);
    }
    args.push("--no-skills");
    if (options.skillPath) {
      args.push("--skill", options.skillPath);
    }
    args.push("--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp");
  }
  if (options.model) {
    if (options.provider) {
      args.push("--provider", options.provider);
    }
    args.push("--model", options.model);
  }
  if (options.reasoningEffort) {
    args.push("--thinking", options.reasoningEffort);
  }
  if (options.mode === "plan") {
    args.push("--tools", "read");
  }
  args.push(options.prompt);
  return args;
}

export function buildPiHarnessArgv(options: HarnessLaunchOptions): HarnessCommand {
  const cmd = process.env.LOOPSYNC_PI_BIN || "pi";
  if (options.inheritUserSettings === true) {
    // `pi -p` hangs on an open stdin pipe.
    return { cmd, args: buildPiArgv(options), stdin: "ignore" };
  }
  const agentDir = piAgentDir();
  const extensionPath = resolvePiCacheExtension(agentDir);
  const skillPath = resolvePiLoopSkill();
  return {
    cmd,
    args: buildPiArgv({
      ...options,
      ...(extensionPath ? { extensionPath } : {}),
      ...(skillPath ? { skillPath } : {}),
    }),
    env: {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: join(options.cwd, ".loopsync", "sessions", "pi"),
    },
    stdin: "ignore",
  };
}

export const piHarness: Harness = {
  name: "pi",
  capabilities: PI_CAPABILITIES,
  buildArgv: buildPiHarnessArgv,
  launch(options) {
    return launchHarness(buildPiHarnessArgv(options), options);
  },
};
