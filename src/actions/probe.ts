import { z } from "zod";
import { defineAction } from "./define-action.js";
import {
  DEFAULT_LOOPSYNC_CONFIG,
  detectProject,
  findLoopsyncConfig,
  loadLoopsyncConfig,
  type Tier1Check,
} from "../adapters/detector.js";
import { loadProjectAdapter } from "../adapters/plugin-loader.js";
import { currentBranchName, currentHeadSha, gitOutput } from "../git/drift.js";

export const probeInputSchema = z.object({}).strict();

export interface ProbeGitInfo {
  isRepo: boolean;
  branch: string | null;
  headSha: string | null;
  defaultBranch: string;
  toplevel: string | null;
}

export interface ProbeAdapterInfo {
  name: string;
  path: string;
  score: number;
}

export interface ProbeResult {
  repoRoot: string;
  ecosystem: "node" | "python" | "rust" | "go" | "make" | "custom";
  packageManager?: string;
  checks: Tier1Check[];
  adapter?: ProbeAdapterInfo;
  config: { present: boolean; path: string | null };
  git: ProbeGitInfo;
}

async function readGitInfo(repoRoot: string, fallbackDefaultBranch: string): Promise<ProbeGitInfo> {
  let toplevel: string | null = null;
  try {
    toplevel = (await gitOutput(repoRoot, ["rev-parse", "--show-toplevel"])).trim() || null;
  } catch {
    return {
      isRepo: false,
      branch: null,
      headSha: null,
      defaultBranch: fallbackDefaultBranch,
      toplevel: null,
    };
  }

  const branch = await currentBranchName(repoRoot).catch(() => "");
  const headSha = await currentHeadSha(repoRoot).catch(() => "");
  let defaultBranch = fallbackDefaultBranch;
  try {
    const remoteHead = (
      await gitOutput(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    ).trim();
    if (remoteHead) {
      defaultBranch = remoteHead.replace(/^origin\//, "");
    }
  } catch {
    // No origin/HEAD; keep the config/default fallback.
  }

  return {
    isRepo: true,
    branch: branch || null,
    headSha: headSha || null,
    defaultBranch,
    toplevel,
  };
}

export const probeAction = defineAction({
  name: "probe",
  description:
    "Detect the repository ecosystem, Tier 1 checks, loopsync config, and git base metadata.",
  inputSchema: probeInputSchema,
  async handler(_input, ctx): Promise<ProbeResult> {
    const configFile = await findLoopsyncConfig(ctx.repoRoot);
    const config = (await loadLoopsyncConfig(ctx.repoRoot)) ?? DEFAULT_LOOPSYNC_CONFIG;
    const git = await readGitInfo(ctx.repoRoot, config.project.defaultBranch);

    if (config.project.adapter) {
      const adapter = await loadProjectAdapter(ctx.repoRoot, config.project.adapter);
      const score = await adapter.detect(ctx.repoRoot);
      return {
        repoRoot: ctx.repoRoot,
        ecosystem: "custom",
        checks: [],
        adapter: { name: adapter.name, path: config.project.adapter, score },
        config: { present: configFile !== null, path: configFile?.path ?? null },
        git,
      };
    }

    const detected = await detectProject(ctx.repoRoot);
    return {
      repoRoot: ctx.repoRoot,
      ecosystem: detected.ecosystem,
      ...(detected.packageManager ? { packageManager: detected.packageManager } : {}),
      checks: detected.checks,
      config: { present: configFile !== null, path: configFile?.path ?? null },
      git,
    };
  },
});
