import { execFile, spawn } from "node:child_process";
import { cp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { reportAction, reportInputSchema } from "../src/actions/report.js";
import { statsAction, statsInputSchema } from "../src/actions/stats.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "telemetry");
const TSX = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = join(REPO_ROOT, "src", "bin", "loopsync.ts");
const MCP = join(REPO_ROOT, "src", "bin", "loopsync-mcp.ts");

const tempDirs: string[] = [];

async function repoWithFixtures(): Promise<string> {
  const dir = await makeTempDir("loopsync-report-stats-");
  tempDirs.push(dir);
  await cp(FIXTURES, join(dir, ".loopsync", "telemetry"), { recursive: true });
  return dir;
}

function childEnv(repo: string): NodeJS.ProcessEnv {
  return { ...process.env, LOOPSYNC_REPO_ROOT: repo, LOOPSYNC_WORKER: "1" };
}

async function runCli(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [TSX, CLI, ...args], {
    env: childEnv(repo),
  });
  return stdout;
}

/** Start the MCP server over stdio, send initialize + tools/list, return the tool names. */
async function listMcpTools(repo: string): Promise<string[]> {
  const child = spawn(process.execPath, [TSX, MCP], {
    env: childEnv(repo),
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    return await new Promise<string[]>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("MCP tools/list timed out")), 20_000);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`MCP server exited early with code ${code}`));
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line.length === 0) continue;
          const message = JSON.parse(line) as {
            id?: number;
            result?: { tools?: Array<{ name: string }> };
          };
          if (message.id === 1) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`
            );
          } else if (message.id === 2) {
            clearTimeout(timer);
            resolve((message.result?.tools ?? []).map((tool) => tool.name));
          }
        }
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "report-stats-test", version: "0.0.0" },
          },
        })}\n`
      );
    });
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGKILL");
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

describe("report action", () => {
  it("returns the run report plus a text table", async () => {
    const repo = await repoWithFixtures();
    const result = await reportAction.handler(reportInputSchema.parse({ runId: "run-a" }), {
      repoRoot: repo,
    });
    expect(result.runId).toBe("run-a");
    expect(result.totals.costUsd).toBe(1);
    expect(result.markdown).toContain("# Run report: run-a");
    expect(result.markdown).toContain("| Cost | $1.0000 |");
    for (const task of result.tasks) {
      expect(result.markdown).toContain(`| ${task.taskId} | ${task.attempts} | ${task.outcome} |`);
    }
  });

  it("rejects a missing runId", () => {
    expect(reportInputSchema.safeParse({}).success).toBe(false);
  });
});

describe("stats action", () => {
  it("returns the aggregate stats plus a text summary", async () => {
    const repo = await repoWithFixtures();
    const result = await statsAction.handler(statsInputSchema.parse({}), { repoRoot: repo });
    expect(result.runs).toBe(3);
    expect(result.tasks).toBe(5);
    expect(result.passAt1).toBe(0.6);
    expect(result.totalCostUsd).toBe(3);
    expect(result.landed).toBe(2);
    expect(result.markdown).toContain("| Runs | 3 |");
    expect(result.markdown).toContain("| pass@1 | 60.0% |");
    expect(result.markdown).toContain("| Cost per passed task | $0.7500 |");
  });

  it("coerces a CLI string limit and rejects bad input", () => {
    expect(statsInputSchema.parse({ limit: "2" })).toEqual({ limit: 2 });
    expect(statsInputSchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(statsInputSchema.safeParse({ since: "not-a-date" }).success).toBe(false);
    expect(statsInputSchema.parse({ since: "2026-11-01T00:00:00Z" })).toEqual({
      since: "2026-11-01T00:00:00Z",
    });
  });
});

describe("report and stats CLI + MCP parity", () => {
  it("CLI help and MCP tools/list both list report and stats", async () => {
    const repo = await repoWithFixtures();
    const help = await runCli(repo, ["--help"]);
    expect(help).toMatch(/^\s+report\s/m);
    expect(help).toMatch(/^\s+stats\s/m);
    const tools = await listMcpTools(repo);
    expect(tools).toContain("report");
    expect(tools).toContain("stats");
  }, 30_000);

  it("CLI prints a table without --json and JSON with --json", async () => {
    const repo = await repoWithFixtures();
    const table = await runCli(repo, ["report", "--run-id", "run-a"]);
    expect(table).toContain("# Run report: run-a");
    expect(table).toContain("| Metric | Value |");
    const json = JSON.parse(await runCli(repo, ["report", "--run-id", "run-a", "--json"])) as {
      runId: string;
      totals: { costUsd: number };
    };
    expect(json.runId).toBe("run-a");
    expect(json.totals.costUsd).toBe(1);

    const summary = await runCli(repo, ["stats", "--limit", "3"]);
    expect(summary).toContain("# Telemetry stats");
    expect(summary).toContain("| Runs | 3 |");
  }, 30_000);
});
