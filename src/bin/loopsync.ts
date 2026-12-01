#!/usr/bin/env node
import { z } from "zod";
import { actions, getAction, type RegistryAction } from "../actions/registry.js";
import { invokeAction } from "../actions/define-action.js";
import { resolveRepoRoot } from "../git/worktree.js";
import { VERSION } from "../version.js";
import { parseArrayFlag, parseObjectFlag, storeFlagValue } from "./cli-args.js";

interface ParsedCli {
  command: string | null;
  input: Record<string, unknown>;
  json: boolean;
  help: boolean;
  version: boolean;
}

const KEY_ALIASES: Record<string, string> = {
  run: "runId",
  ref: "target",
  /** `--role` is repeatable and maps to the `roles` array input. */
  role: "roles",
};

/** `--ref` is `target` for drift and `ref` for baseline; follow the action schema. */
function resolveAliases(
  action: RegistryAction,
  input: Record<string, unknown>
): Record<string, unknown> {
  const shape = (action.inputSchema as z.ZodObject<z.ZodRawShape>).shape ?? {};
  if (input.target !== undefined && !("target" in shape) && "ref" in shape) {
    const { target, ...rest } = input;
    return { ...rest, ref: target };
  }
  return input;
}

function normalizeKey(raw: string): string {
  const camel = raw.replace(/-([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase());
  return KEY_ALIASES[camel] ?? camel;
}

/** Commands that take positional words, and the input fields those words fill in order. */
const POSITIONAL_FIELDS: Record<string, readonly string[]> = {
  loops: ["op", "name"],
  task: ["op"],
  profile: ["op", "name"],
  config: ["op", "key", "value"],
};

function parseArgv(argv: string[]): ParsedCli {
  const parsed: ParsedCli = { command: null, input: {}, json: false, help: false, version: false };
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      // `loopsync update --version v0.2.0` pins a release; anywhere else the
      // bare flag still prints the CLI version.
      const next = argv[index + 1];
      if (parsed.command === "update" && next !== undefined && !next.startsWith("-")) {
        parsed.input.version = next;
        index += 1;
        continue;
      }
      parsed.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals >= 0) {
        storeFlagValue(
          parsed.input,
          normalizeKey(arg.slice(2, equals)),
          arg.slice(equals + 1)
        );
        continue;
      }
      const rawKey = arg.slice(2);
      if (rawKey.startsWith("no-")) {
        parsed.input[normalizeKey(rawKey.slice(3))] = false;
        continue;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        storeFlagValue(parsed.input, normalizeKey(rawKey), next);
        index += 1;
      } else if (normalizeKey(rawKey) === "roles") {
        throw new Error("Missing value for --role.");
      } else {
        parsed.input[normalizeKey(rawKey)] = true;
      }
      continue;
    }
    if (parsed.command === null) {
      parsed.command = arg;
      continue;
    }
    positionals.push(arg);
  }

  // `loops`, `task`, `profile`, and `config` take a mandatory sub-verb: `loops list`,
  // `loops run <name>`, `task list`, `profile use <name>`, or `config set <key> <value>`.
  if (positionals.length > 0) {
    const fields = POSITIONAL_FIELDS[parsed.command ?? ""];
    if (fields === undefined) {
      throw new Error(`Unexpected argument: ${positionals[0]}`);
    }
    if (parsed.command === "profile" || parsed.command === "config") {
      for (const positional of positionals) {
        const field = fields.find((candidate) => parsed.input[candidate] === undefined);
        if (field === undefined) {
          throw new Error(`Unexpected argument: ${positional}`);
        }
        parsed.input[field] = positional;
      }
      return parsed;
    }
    for (const positional of positionals) {
      if (parsed.input.op === undefined) {
        parsed.input.op = positional;
        continue;
      }
      if (parsed.command === "loops" && parsed.input.name === undefined) {
        parsed.input.name = positional;
        continue;
      }
      throw new Error(`Unexpected argument: ${positional}`);
    }
  }
  return parsed;
}

/** Follow optional/default wrappers to decide whether a CLI flag maps to an array field. */
function isArraySchema(field: z.ZodTypeAny): boolean {
  if (field instanceof z.ZodArray) {
    return true;
  }
  if (field instanceof z.ZodOptional || field instanceof z.ZodNullable) {
    return isArraySchema(field.unwrap());
  }
  if (field instanceof z.ZodDefault) {
    return isArraySchema(field.removeDefault());
  }
  return false;
}

/** Follow optional/default wrappers to decide whether a CLI flag maps to an object field. */
function isObjectSchema(field: z.ZodTypeAny): boolean {
  if (field instanceof z.ZodObject) {
    return true;
  }
  if (field instanceof z.ZodOptional || field instanceof z.ZodNullable) {
    return isObjectSchema(field.unwrap());
  }
  if (field instanceof z.ZodDefault) {
    return isObjectSchema(field.removeDefault());
  }
  return false;
}

/**
 * CLI flags arrive as strings. Array flags use a JSON array string
 * (`--criteria '["first","second"]'`) or comma-separated values
 * (`--owned-paths a,b`). Values that are already arrays, such as repeated `--role`
 * flags, pass through unchanged. MCP clients pass real arrays and never reach this path.
 */
function coerceCliValues(
  action: RegistryAction,
  input: Record<string, unknown>
): Record<string, unknown> {
  const shape = (action.inputSchema as z.ZodObject<z.ZodRawShape>).shape ?? {};
  const output: Record<string, unknown> = { ...input };
  for (const [key, field] of Object.entries(shape)) {
    const value = output[key];
    if (typeof value === "string" && isArraySchema(field)) {
      output[key] = parseArrayFlag(value);
    } else if (typeof value === "string" && isObjectSchema(field)) {
      output[key] = parseObjectFlag(value);
    }
  }
  return output;
}

function schemaKeys(action: RegistryAction): string[] {
  const schema = action.inputSchema as z.ZodObject<z.ZodRawShape>;
  return Object.keys(schema.shape ?? {});
}

function usage(): string {
  const lines = [
    `loopsync ${VERSION} — repo isolation, verification and GitHub lifecycle for coding agents`,
    "",
    "Usage: loopsync <command> [options] [--json]",
    "",
    "Commands:",
  ];
  const width = Math.max(...actions.map((action) => action.name.length));
  for (const action of actions) {
    lines.push(`  ${action.name.padEnd(width)} ${action.description}`);
  }
  lines.push("", "Global options:", "  --json      Print machine-readable JSON", "  --help      Show help");
  return lines.join("\n");
}

const SUBCOMMAND_USAGE: Record<string, string[]> = {
  loops: [
    "loopsync loops — List or run LOOPS.md label-triggered loops.",
    "",
    "Usage: loopsync loops list",
    "       loopsync loops run <name> [--dry-run]",
  ],
  task: [
    "loopsync task — List, add, edit, retry, or budget a run's tasks.json.",
    "",
    "Usage: loopsync task list --run-id <id>",
    "       loopsync task add --run-id <id> --title <t> [--context a,b] [--wave N] [--depends-on T1,T2] [--owned-paths a,b]",
    "       loopsync task set --run-id <id> --id T1 [--title <t>] [--context a,b] [--wave N] [--depends-on T1,T2] [--owned-paths a,b]",
    "       loopsync task retry --run-id <id> --id T1",
    "       loopsync task budget --run-id <id> [--max-run-usd N] [--max-task-wall-clock-sec N] [--max-run-wall-clock-sec N]",
  ],
  profile: [
    "loopsync profile — List role profiles or switch the active one.",
    "",
    "Usage: loopsync profile list",
    "       loopsync profile use <name>",
  ],
  config: [
    "loopsync config — Get or set a dotted key in the global loopsync config.json.",
    "",
    "Usage: loopsync config get <key>",
    "       loopsync config set <key> <value>   (e.g. config set roles.builder.model deepseek-v5-flash)",
  ],
  doctor: [
    "loopsync doctor — Check harness OAuth, the Pi cache extension, and ~/.claude/settings.json.",
    "",
    "Usage: loopsync doctor [--offline]   (each check: pass | fail | blocked | skipped | error)",
  ],
  wave: [
    "loopsync wave — Run one task wave in isolated worktrees.",
    "",
    "Usage: loopsync wave [--run-id <id>] [--harness <name>] [--role <role>=<harness>:<model>[@<provider>][,fallback=<harness>:<model>[@<provider>]]]... [--max-workers <n>] [--dry-run]",
    "       Repeat --role once for each role. The value is not split on commas.",
  ],
};

function commandUsage(action: RegistryAction): string {
  const keys = schemaKeys(action);
  const heading = SUBCOMMAND_USAGE[action.name] ?? [
    `loopsync ${action.name} — ${action.description}`,
  ];
  return [
    ...heading,
    "",
    keys.length > 0
      ? `Options: ${keys.map((key) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`).join(", ")}`
      : "Options: none",
    "Add --json for machine-readable output.",
  ].join("\n");
}

function formatHuman(value: unknown, indent = ""): string {
  if (value === null || value === undefined) {
    return `${indent}${String(value)}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}[]`;
    }
    return value
      .map((entry) =>
        entry !== null && typeof entry === "object"
          ? `${indent}-\n${formatHuman(entry, `${indent}  `)}`
          : `${indent}- ${String(entry)}`
      )
      .join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return `${indent}{}`;
    }
    return entries
      .map(([key, entry]) => {
        if (entry !== null && typeof entry === "object") {
          return `${indent}${key}:\n${formatHuman(entry, `${indent}  `)}`;
        }
        const text = String(entry);
        return text.includes("\n")
          ? `${indent}${key}:\n${text.split("\n").map((line) => `${indent}  ${line}`).join("\n")}`
          : `${indent}${key}: ${text}`;
      })
      .join("\n");
  }
  return `${indent}${String(value)}`;
}

function resultFailed(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const record = result as Record<string, unknown>;
  if (record.passed === false || record.ok === false) {
    return true;
  }
  return record.status === "conflicted";
}

function errorExitCode(error: unknown): number {
  if (error && typeof error === "object" && "exitCode" in error) {
    const code = (error as { exitCode?: unknown }).exitCode;
    if (typeof code === "number" && Number.isInteger(code) && code > 0) {
      return code;
    }
  }
  return 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgv(argv);

  if (parsed.version) {
    console.log(VERSION);
    return 0;
  }
  if (parsed.command === null) {
    console.log(usage());
    return parsed.help ? 0 : 1;
  }

  const action = getAction(parsed.command);
  if (!action) {
    console.error(`Unknown command: ${parsed.command}`);
    console.error(usage());
    return 2;
  }
  if (parsed.help) {
    console.log(commandUsage(action));
    return 0;
  }

  const validated = action.inputSchema.safeParse(
    coerceCliValues(action, resolveAliases(action, parsed.input))
  );
  if (!validated.success) {
    console.error(`Invalid arguments for ${action.name}:`);
    for (const issue of validated.error.issues) {
      console.error(`  - ${issue.path.join(".") || "<root>"}: ${issue.message}`);
    }
    return 2;
  }

  const repoRoot = process.env.LOOPSYNC_REPO_ROOT || (await resolveRepoRoot(process.cwd()));
  const result = await invokeAction(
    action,
    validated.data,
    { repoRoot, cwd: process.cwd() },
    "cli"
  );

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (
    result !== null &&
    typeof result === "object" &&
    typeof (result as { markdown?: unknown }).markdown === "string"
  ) {
    console.log((result as { markdown: string }).markdown);
  } else {
    console.log(formatHuman(result));
  }
  return resultFailed(result) ? 1 : 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (process.argv.includes("--json")) {
      console.error(
        JSON.stringify(
          { ok: false, error: errorMessage(error), exitCode: errorExitCode(error) },
          null,
          2
        )
      );
    } else {
      console.error(`loopsync: ${errorMessage(error)}`);
    }
    process.exitCode = errorExitCode(error);
  });
