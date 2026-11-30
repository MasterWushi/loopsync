import { mkdir, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { gitOutput } from "../git/drift.js";
import type { CommandResult } from "../verify/tier1.js";
import type { AdapterContext, ProjectAdapter, TruncatedCommandResult } from "./types.js";

const ADAPTER_EXTENSIONS = new Set([".js", ".mjs", ".ts"]);

function isInside(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath === "" ||
    (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath))
  );
}

function notFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Resolve `project.adapter` inside the repository root. Rejects lexical escapes
 * (`..`) before touching the filesystem and symlink escapes via `realpath`.
 */
export async function resolveAdapterPath(repoRoot: string, configured: string): Promise<string> {
  const value = configured.trim();
  if (!value) {
    throw new Error("project.adapter is empty; set it to a .js, .mjs, or .ts module path");
  }
  const root = resolve(repoRoot);
  const candidate = isAbsolute(value) ? resolve(value) : resolve(root, value);
  if (!isInside(root, candidate)) {
    throw new Error(`Adapter path ${JSON.stringify(value)} escapes repository root ${root}`);
  }
  const extension = extname(candidate).toLowerCase();
  if (!ADAPTER_EXTENSIONS.has(extension)) {
    throw new Error(
      `Adapter must be a .js, .mjs, or .ts module (got ${JSON.stringify(value)})`
    );
  }

  let realRoot: string;
  let realFile: string;
  try {
    [realRoot, realFile] = await Promise.all([realpath(root), realpath(candidate)]);
  } catch (error) {
    if (notFound(error)) {
      throw new Error(`Adapter module not found: ${candidate}`);
    }
    throw error;
  }
  if (!isInside(realRoot, realFile)) {
    throw new Error(
      `Adapter path ${JSON.stringify(value)} resolves outside repository root via a symlink ` +
        `(${realFile})`
    );
  }
  return realFile;
}

// Use Node's native loader even when a bundler (tsx, Vitest) transforms this module:
// adapter files come from the checked-out repo, not from the bundle graph.
const nativeImport = new Function("specifier", "return import(specifier)") as (
  specifier: string
) => Promise<unknown>;

async function importAdapterModule(filePath: string): Promise<unknown> {
  try {
    return await nativeImport(pathToFileURL(filePath).href);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (filePath.endsWith(".ts")) {
      throw new Error(
        `Failed to import TypeScript adapter ${filePath} on Node ${process.version}: ${reason}. ` +
          "Node >= 22.18 strips TypeScript types natively; upgrade Node or ship a .js/.mjs adapter."
      );
    }
    throw new Error(`Failed to import adapter ${filePath}: ${reason}`);
  }
}

/** Validate the default export's shape without calling any adapter method. */
export function validateAdapterShape(value: unknown, source: string): ProjectAdapter {
  const fail = (reason: string): never => {
    throw new Error(`Invalid ProjectAdapter default export in ${source}: ${reason}`);
  };
  if (typeof value !== "object" || value === null) {
    fail("default export must be an object");
  }
  const adapter = value as Record<string, unknown>;
  if (typeof adapter.name !== "string" || adapter.name.trim().length === 0) {
    fail("`name` must be a non-empty string");
  }
  for (const member of ["detect", "validate", "test"] as const) {
    if (typeof adapter[member] !== "function") {
      fail(`\`${member}\` must be a function`);
    }
  }
  if (adapter.build !== undefined && typeof adapter.build !== "function") {
    fail("`build` must be a function when present");
  }
  return value as unknown as ProjectAdapter;
}

/** Load and shape-check the configured adapter module (`default` export). */
export async function loadProjectAdapter(
  repoRoot: string,
  configured: string
): Promise<ProjectAdapter> {
  const filePath = await resolveAdapterPath(repoRoot, configured);
  const module = (await importAdapterModule(filePath)) as { default?: unknown };
  return validateAdapterShape(module.default, filePath);
}

/** Git diff names for the adapter context; empty when the base cannot be diffed. */
async function changedFilesBetween(
  cwd: string,
  baseSha: string,
  headSha: string
): Promise<string[]> {
  if (!baseSha || !headSha) {
    return [];
  }
  try {
    const output = await gitOutput(cwd, ["diff", "--name-only", `${baseSha}..${headSha}`]);
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function createAdapterContext(options: {
  worktreePath: string;
  baseSha: string;
  headSha: string;
  artifactDir: string;
}): Promise<AdapterContext> {
  await mkdir(options.artifactDir, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return {
    worktreePath: options.worktreePath,
    baseSha: options.baseSha,
    headSha: options.headSha,
    changedFiles: await changedFilesBetween(
      options.worktreePath,
      options.baseSha,
      options.headSha
    ),
    artifactDir: options.artifactDir,
    env,
  };
}

/** Map an adapter result into the receipt's check-result shape. */
export function toCommandResult(result: TruncatedCommandResult): CommandResult {
  return {
    id: result.id,
    cmd: result.command,
    exitCode: result.exitCode,
    passed: result.passed,
    durationMs: result.durationMs,
    truncated: result.truncated,
    excerpt: redactSecrets(result.headTailExcerpt),
    fullLogPath: result.fullLogPath,
    ...(result.failureHash ? { failureHash: result.failureHash } : {}),
    passedWithBaseline: false,
  };
}

/**
 * Run the adapter's verification sequence: `validate`, `test("affected")`, then
 * optional `build`. Returns receipt-shaped results.
 */
export async function runProjectAdapter(
  adapter: ProjectAdapter,
  ctx: AdapterContext
): Promise<CommandResult[]> {
  await mkdir(ctx.artifactDir, { recursive: true });
  const results: TruncatedCommandResult[] = [];
  try {
    results.push(...(await adapter.validate(ctx)));
    results.push(...(await adapter.test(ctx, "affected")));
    if (adapter.build) {
      results.push(await adapter.build(ctx));
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`ProjectAdapter ${adapter.name} failed: ${reason}`);
  }
  return results.map(toCommandResult);
}
