import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { rolesOverrideSchema } from "../config/roles.js";

export const tier1CheckSchema = z.object({
  id: z.string().min(1),
  cmd: z.string().min(1),
  timeoutSec: z.number().int().positive().default(180),
  required: z.boolean().default(true),
  /** Extra env for this check only; overrides the inherited env and the `CI=true` default. */
  env: z.record(z.string()).optional(),
  /** Reruns of a failed (non-timeout) run; overrides `verification.tier1Retries`. */
  retries: z.number().int().min(0).max(3).optional(),
  /**
   * Faster command for worker-attempt (quick) verify. `{changedFiles}` becomes the changed
   * files as POSIX single-quoted shell arguments. The full `cmd` runs when quick is not safe.
   */
  quick: z.string().min(1).optional(),
});

export type Tier1Check = z.infer<typeof tier1CheckSchema>;

/** Same shape as a Tier 1 check without `required`: any setup command failure fails the operation. */
export const worktreeSetupCommandSchema = z.object({
  id: z.string().min(1),
  cmd: z.string().min(1),
  timeoutSec: z.number().int().positive().default(600),
});

export type WorktreeSetupCommand = z.infer<typeof worktreeSetupCommandSchema>;

export const TIER2_CAPTURES = ["aria-snapshot", "screenshot", "console-errors"] as const;

export const tier2CaptureSchema = z.enum(TIER2_CAPTURES);

export const DEFAULT_TIER2_BASELINE_DIR = ".loopsync/baselines/tier2";

export const tier2ConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** User-declared preview command, run with `shell: true` in the worktree. */
  previewCmd: z.string().min(1).optional(),
  readyUrl: z.string().min(1).optional(),
  readyTimeoutSec: z.number().int().positive().default(60),
  routes: z.array(z.string().min(1)).default(["/"]),
  capture: z.array(tier2CaptureSchema).default([...TIER2_CAPTURES]),
  playwrightCmd: z.string().min(1).default("playwright-cli"),
  baselineDir: z.string().min(1).default(DEFAULT_TIER2_BASELINE_DIR),
});

export type Tier2Config = z.infer<typeof tier2ConfigSchema>;

export const DEFAULT_JUDGE_API_KEY_ENV = "LOOPSYNC_JUDGE_API_KEY";
export const DEFAULT_JUDGE_EVAL_LOG_PATH = ".loopsync/judge-eval.jsonl";

export const tier3ConfigSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(["shadow", "gated"]).default("shadow"),
  /** OpenAI-compatible endpoint base, for example https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1 */
  baseUrl: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).default(DEFAULT_JUDGE_API_KEY_ENV),
  minConfidence: z.number().min(0).max(1).default(0.85),
  /** Cross-family model used only when the primary verdict is uncertain or below minConfidence. */
  fallbackModel: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().default(10000),
  evalLogPath: z.string().min(1).default(DEFAULT_JUDGE_EVAL_LOG_PATH),
  costPerCallUsd: z.number().nonnegative().default(0),
});

export type Tier3Config = z.infer<typeof tier3ConfigSchema>;

export const DEFAULT_EXTRACTOR_API_KEY_ENV = "LOOPSYNC_EXTRACTOR_API_KEY";
export const DEFAULT_ROUTER_API_KEY_ENV = "LOOPSYNC_ROUTER_API_KEY";

/** System 1 log extraction: turn a long failing log into a compact failure list. */
export const extractorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** OpenAI-compatible endpoint base, same shape as `verification.tier3.baseUrl`. */
  baseUrl: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).default(DEFAULT_EXTRACTOR_API_KEY_ENV),
  timeoutMs: z.number().int().positive().default(8000),
});

export type ExtractorConfig = z.infer<typeof extractorConfigSchema>;

/** One MCP server definition, passed through to the harness config unchanged. */
export const mcpServerSchema = z
  .object({
    command: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
  })
  .passthrough()
  .refine((server) => server.command !== undefined || server.url !== undefined, {
    message: "MCP server needs a command or url",
  });

export type McpServerDefinition = z.infer<typeof mcpServerSchema>;

export const customToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  readOnly: z.boolean().default(false),
  /**
   * MCP server that owns this tool. Defaults to the server in a Claude tool name
   * `mcp__<server>__<tool>` (the first `__` after the prefix ends the server).
   */
  server: z.string().min(1).optional(),
});

export type CustomTool = z.infer<typeof customToolSchema>;

/** Optional router that narrows a large custom tool set to the tools a task needs. */
export const toolPruningConfigSchema = z.object({
  enabled: z.boolean().default(false),
  threshold: z.number().int().nonnegative().default(15),
  baseUrl: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).default(DEFAULT_ROUTER_API_KEY_ENV),
  timeoutMs: z.number().int().positive().default(5000),
  customTools: z.array(customToolSchema).default([]),
  /** MCP server definitions for pruned tools; wins over `.mcp.json` at the repo root. */
  mcpServers: z.record(z.string(), mcpServerSchema).default({}),
});

export type ToolPruningConfig = z.infer<typeof toolPruningConfigSchema>;

export const harnessConfigSchema = z
  .object({
    /** Let headless workers load the user's personal CLI settings, MCP servers, and plugins. */
    inheritUserSettings: z.boolean().default(false),
    toolPruning: toolPruningConfigSchema.default({}),
    /** Model passed to every worker (Claude Code `--model`). Absent means the harness default. */
    model: z.string().min(1).optional(),
  })
  .default({});

export type HarnessConfig = z.infer<typeof harnessConfigSchema>;

/** Local telemetry under `.loopsync/telemetry/<runId>/`. Nothing leaves the machine unless export is set. */
export const telemetryConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Record prompt and output content, not only metadata. */
    content: z.boolean().default(false),
    export: z
      .object({
        endpoint: z.string().url().optional(),
        headers: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  })
  .default({});

export type TelemetryConfig = z.infer<typeof telemetryConfigSchema>;

export const DEFAULT_PROTECTED_PATHS = [
  ".github/workflows/**",
  "infra/terraform/**",
  "**/migrations/**",
  "loopsync.json",
  "INVARIANTS.md",
] as const;

export const DEFAULT_LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "Cargo.lock",
  "uv.lock",
] as const;

/** Changed files that make a quick Tier 1 check run its full `cmd` instead. */
export const DEFAULT_QUICK_FULL_SUITE_PATTERNS = [
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/bun.lockb",
  "**/Cargo.lock",
  "**/uv.lock",
  "**/poetry.lock",
  "**/go.sum",
  "**/package.json",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "loopsync.json",
  "loopsync.yaml",
  "**/test/setup/**",
  "**/pyproject.toml",
  "**/Cargo.toml",
  "**/go.mod",
  "Makefile",
] as const;

export const loopsyncConfigSchema = z.object({
  $schema: z.string().optional(),
  version: z.number().int().positive().default(1),
  project: z
    .object({
      defaultBranch: z.string().min(1).default("main"),
      adapter: z.string().optional(),
      baselinePath: z.string().optional(),
    })
    .default({}),
  harness: harnessConfigSchema,
  telemetry: telemetryConfigSchema,
  guards: z
    .object({
      protectedPaths: z.array(z.string()).default([...DEFAULT_PROTECTED_PATHS]),
      lockfiles: z.array(z.string()).default([...DEFAULT_LOCKFILES]),
      maxDiffFiles: z.number().int().positive().default(40),
      maxDiffLines: z.number().int().positive().default(2500),
      /** verify warns when the run diff reaches this share of maxDiffLines or maxDiffFiles. */
      diffWarnRatio: z.number().gt(0).max(1).default(0.8),
    })
    .default({}),
  verification: z
    .object({
      tier1: z.array(tier1CheckSchema).default([]),
      /** Reruns of a failed (non-timeout) Tier 1 check before it counts as failed. */
      tier1Retries: z.number().int().min(0).max(3).default(1),
      /** Globs; a matching changed file makes quick-mode checks run their full `cmd`. */
      quickFullSuitePatterns: z
        .array(z.string().min(1))
        .default([...DEFAULT_QUICK_FULL_SUITE_PATTERNS]),
      tier2: tier2ConfigSchema.default({}),
      tier3: tier3ConfigSchema.default({}),
      extractor: extractorConfigSchema.default({}),
    })
    .default({}),
  worktree: z
    .object({
      setup: z
        .object({
          /** Paths to symlink from the main checkout; absent means ecosystem defaults. */
          linkPaths: z.array(z.string().min(1)).optional(),
          commands: z.array(worktreeSetupCommandSchema).default([]),
        })
        .default({}),
    })
    .default({}),
  wave: z
    .object({
      /** Delay between worker starts; the first worker starts immediately. */
      fanoutStaggerMs: z.number().int().nonnegative().default(5000),
    })
    .default({}),
  circuitBreakers: z
    .object({
      maxWaveRetries: z.number().int().positive().default(3),
      identicalFailureAbortCount: z.number().int().positive().default(3),
      maxTurnsPerTask: z.number().int().positive().default(25),
      maxTaskWallClockSec: z.number().int().positive().default(900),
      maxRunWallClockSec: z.number().int().positive().default(3600),
      maxRunUsd: z.number().nonnegative().default(15),
      toolOutputMaxChars: z.number().int().positive().default(4000),
    })
    .default({}),
  /** Optional repo-level role overrides (MASTER_SPEC Section 4, layer 2). */
  roles: rolesOverrideSchema.optional(),
});

export type LoopsyncConfig = z.infer<typeof loopsyncConfigSchema>;

/** Parsed config with every section and field filled from spec defaults. */
export const DEFAULT_LOOPSYNC_CONFIG: LoopsyncConfig = loopsyncConfigSchema.parse({});

export interface LoopsyncConfigFile {
  readonly path: string;
  readonly format: "json" | "yaml";
}

export interface DetectedProject {
  ecosystem: "node" | "python" | "rust" | "go" | "make" | "custom";
  packageManager?: string;
  checks: Tier1Check[];
  configPath?: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** `loopsync.json` wins over `loopsync.yaml` when both exist. */
export async function findLoopsyncConfig(repoRoot: string): Promise<LoopsyncConfigFile | null> {
  const jsonPath = join(repoRoot, "loopsync.json");
  if (await exists(jsonPath)) {
    return { path: jsonPath, format: "json" };
  }
  const yamlPath = join(repoRoot, "loopsync.yaml");
  if (await exists(yamlPath)) {
    return { path: yamlPath, format: "yaml" };
  }
  return null;
}

export async function loadLoopsyncConfigFile(file: LoopsyncConfigFile): Promise<LoopsyncConfig> {
  const raw = await readFile(file.path, "utf8");
  let data: unknown;
  try {
    data = file.format === "json" ? JSON.parse(raw) : parseYaml(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${file.format} in ${file.path}: ${reason}`);
  }
  const parsed = loopsyncConfigSchema.safeParse(data ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid loopsync config in ${file.path}: ${issues}`);
  }
  return parsed.data;
}

/** Load `loopsync.json` or `loopsync.yaml`; returns null when neither exists. */
export async function loadLoopsyncConfig(repoRoot: string): Promise<LoopsyncConfig | null> {
  const file = await findLoopsyncConfig(repoRoot);
  return file ? loadLoopsyncConfigFile(file) : null;
}

export async function detectProject(repoRoot: string): Promise<DetectedProject> {
  const configFile = await findLoopsyncConfig(repoRoot);
  if (configFile) {
    const cfg = await loadLoopsyncConfigFile(configFile);
    if (cfg.verification.tier1.length > 0) {
      return { ecosystem: "custom", checks: cfg.verification.tier1, configPath: configFile.path };
    }
  }

  const pkgPath = join(repoRoot, "package.json");
  if (await exists(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    const scripts = pkg.scripts ?? {};
    const pm = (await exists(join(repoRoot, "pnpm-lock.yaml")))
      ? "pnpm"
      : (await exists(join(repoRoot, "bun.lock"))) || (await exists(join(repoRoot, "bun.lockb")))
        ? "bun"
        : (await exists(join(repoRoot, "yarn.lock")))
          ? "yarn"
          : "npm run";

    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const usesVitest =
      Object.prototype.hasOwnProperty.call(deps, "vitest") &&
      typeof scripts.test === "string" &&
      /\bvitest\b/.test(scripts.test);
    const vitestRunner =
      pm === "pnpm"
        ? "pnpm exec vitest"
        : pm === "yarn"
          ? "yarn vitest"
          : pm === "bun"
            ? "bunx vitest"
            : "npx vitest";

    const checks: Tier1Check[] = [];
    for (const [id, scriptName] of [
      ["format", "format:check"],
      ["lint", "lint"],
      ["typecheck", "typecheck"],
      ["test", "test"],
      ["build", "build"],
    ] as const) {
      if (scripts[scriptName]) {
        checks.push({
          id,
          cmd: `${pm} ${scriptName}`,
          timeoutSec: 180,
          required: true,
          ...(id === "test" && usesVitest
            ? { quick: `${vitestRunner} related --run {changedFiles}` }
            : {}),
        });
      }
    }
    return {
      ecosystem: "node",
      packageManager: pm,
      checks,
      ...(configFile ? { configPath: configFile.path } : {}),
    };
  }

  if (await exists(join(repoRoot, "pyproject.toml"))) {
    const prefix = (await exists(join(repoRoot, "uv.lock"))) ? "uv run " : "";
    return {
      ecosystem: "python",
      packageManager: prefix ? "uv" : "python",
      checks: [
        { id: "lint", cmd: `${prefix}ruff check .`, timeoutSec: 120, required: true },
        { id: "test", cmd: `${prefix}pytest -q`, timeoutSec: 300, required: true },
      ],
      ...(configFile ? { configPath: configFile.path } : {}),
    };
  }

  if (await exists(join(repoRoot, "Cargo.toml"))) {
    return {
      ecosystem: "rust",
      packageManager: "cargo",
      checks: [
        { id: "lint", cmd: "cargo clippy --all-targets -- -D warnings", timeoutSec: 180, required: true },
        { id: "test", cmd: "cargo test", timeoutSec: 300, required: true },
      ],
      ...(configFile ? { configPath: configFile.path } : {}),
    };
  }

  if (await exists(join(repoRoot, "go.mod"))) {
    return {
      ecosystem: "go",
      packageManager: "go",
      checks: [
        { id: "lint", cmd: "go vet ./...", timeoutSec: 120, required: true },
        { id: "test", cmd: "go test ./...", timeoutSec: 300, required: true },
      ],
      ...(configFile ? { configPath: configFile.path } : {}),
    };
  }

  return {
    ecosystem: "make",
    packageManager: "make",
    checks: [{ id: "test", cmd: "make test", timeoutSec: 300, required: true }],
    ...(configFile ? { configPath: configFile.path } : {}),
  };
}
