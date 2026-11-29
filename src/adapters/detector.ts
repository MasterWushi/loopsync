import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Tier1Check {
  id: string;
  cmd: string;
  timeoutSec: number;
  required: boolean;
}

export interface DetectedProject {
  ecosystem: "node" | "python" | "rust" | "go" | "make" | "custom";
  packageManager?: string;
  checks: Tier1Check[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function detectProject(repoRoot: string): Promise<DetectedProject> {
  const configPath = join(repoRoot, "loopsync.json");
  if (await exists(configPath)) {
    const cfg = JSON.parse(await readFile(configPath, "utf8"));
    if (cfg.verification?.tier1?.length) {
      return { ecosystem: "custom", checks: cfg.verification.tier1 };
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

    const checks: Tier1Check[] = [];
    for (const [id, scriptName] of [
      ["format", "format:check"],
      ["lint", "lint"],
      ["typecheck", "typecheck"],
      ["test", "test"],
      ["build", "build"],
    ] as const) {
      if (scripts[scriptName]) {
        checks.push({ id, cmd: `${pm} ${scriptName}`, timeoutSec: 180, required: true });
      }
    }
    return { ecosystem: "node", packageManager: pm, checks };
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
    };
  }

  return {
    ecosystem: "make",
    packageManager: "make",
    checks: [{ id: "test", cmd: "make test", timeoutSec: 300, required: true }],
  };
}
