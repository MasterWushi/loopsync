import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeWave, waveInputSchema, type WaveDeps } from "../src/actions/wave.js";
import { createWorktree } from "../src/git/worktree.js";
import {
  runDirectory,
  tasksJsonSchema,
  writeRunState,
  writeTasks,
} from "../src/state/store.js";
import {
  flushTelemetry,
  telemetryDirectory,
  telemetryStreamPath,
  type TelemetryStream,
} from "../src/telemetry/index.js";
import { git, gitCommit, initRepo, makeTempDir, removeTempDir, writeFixture } from "./helpers.js";

const RUN_ID = "tclaude";
const NO_WAIT: WaveDeps = { staggerMs: 0, delay: async () => undefined };
const SECRET = `ghp_${"a1B2c3D4e5".repeat(3)}`;

type JsonRecord = Record<string, unknown>;

/** Every file under `dir`, recursively; empty when `dir` is missing. */
async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

async function setupRun(root: string, telemetry: JsonRecord): Promise<string> {
  const repo = join(root, "repo");
  await initRepo(repo);
  await git(repo, ["config", "user.name", "loopsync-test"]);
  await git(repo, ["config", "user.email", "loopsync@example.test"]);
  await writeFixture(repo, "AGENTS.md", "# Agents\n");
  await writeFixture(
    repo,
    "loopsync.json",
    JSON.stringify({
      verification: { tier1: [{ id: "ok", cmd: "true", timeoutSec: 10, required: true }] },
      telemetry,
    })
  );
  await git(repo, ["add", "-A"]);
  await gitCommit(repo, "base");
  const worktree = await createWorktree(repo, `loopsync/${RUN_ID}`, "main", RUN_ID);
  await writeFixture(runDirectory(repo, RUN_ID), "SPEC.md", "# SPEC\n");
  await writeTasks(
    repo,
    RUN_ID,
    tasksJsonSchema.parse({
      runId: RUN_ID,
      specSha256: "0".repeat(64),
      baseBranch: "main",
      currentWave: 0,
      tasks: [
        {
          id: "T1",
          title: "one",
          wave: 0,
          dependsOn: [],
          ownedPaths: [],
          status: "pending",
          attempts: 0,
          failureHashes: [],
          commitSha: null,
        },
      ],
    })
  );
  const now = new Date().toISOString();
  await writeRunState(repo, RUN_ID, {
    runId: RUN_ID,
    baseBranch: "main",
    baseSha: worktree.baseSha,
    worktreePath: worktree.path,
    status: "initialized",
    currentWave: 0,
    createdAt: now,
    updatedAt: now,
  });
  return repo;
}

/**
 * Fake Claude: dumps argv and env next to its worktree, posts two hooks and one OTLP log
 * payload to the receiver (when it has one), commits a file, and prints a stream-json result.
 */
async function writeFakeHarness(root: string): Promise<string> {
  const path = join(root, "fake-claude.mjs");
  const script = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const cwd = process.cwd();
const args = process.argv.slice(2);
writeFileSync(cwd + ".argv.json", JSON.stringify(args));
writeFileSync(cwd + ".env.json", JSON.stringify(process.env));
const transcript = process.env.FAKE_TRANSCRIPT;
const index = args.indexOf("--settings");
const settings = index >= 0 ? JSON.parse(readFileSync(args[index + 1], "utf8")) : {};
if (settings.hooks) {
  const url = settings.hooks.SessionStart[0].hooks[0].url;
  const headers = { "content-type": "application/json", "x-loopsync-token": process.env.LOOPSYNC_TELEMETRY_TOKEN };
  const hook = async (body) => {
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    writeFileSync(cwd + ".hook-status", String(response.status) + ":" + (await response.text()));
  };
  await hook({ hook_event_name: "SessionStart", session_id: "sess-1", transcript_path: transcript, permission_mode: "dontAsk" });
  await hook({ hook_event_name: "SubagentStop", session_id: "sess-1", agent_transcript_path: transcript + ".missing-agent.jsonl" });
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const attrs = process.env.OTEL_RESOURCE_ATTRIBUTES.split(",").map((pair) => {
    const [key, value] = pair.split("=");
    return { key, value: { stringValue: decodeURIComponent(value) } };
  });
  await fetch(endpoint + "/v1/logs", {
    method: "POST",
    headers,
    body: JSON.stringify({ resourceLogs: [{ resource: { attributes: attrs }, scopeLogs: [{ logRecords: [{ body: { stringValue: "claude_code.api_request" }, attributes: [{ key: "event.name", value: { stringValue: "api_request" } }] }] }] }] }),
  });
}
writeFileSync("task.txt", "work\\n");
execFileSync("git", ["add", "-A"]);
execFileSync("git", ["-c", "user.name=fake", "-c", "user.email=fake@example.test", "commit", "-m", "fake"]);
process.stderr.write("stderr noise\\n");
// A worker that runs \`env\`: the token must not reach any log or telemetry file.
process.stdout.write(JSON.stringify({ type: "env_dump", env: process.env }) + "\\n");
for (const [key, value] of Object.entries(process.env)) {
  process.stderr.write(key + "=" + value + "\\n");
}
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" }) + "\\n");
process.stdout.write(JSON.stringify({
  type: "result", subtype: "success", session_id: "sess-1", is_error: false, num_turns: 3,
  duration_ms: 1200, duration_api_ms: 900, total_cost_usd: 0.25, result: "done ${SECRET}",
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30, cache_creation_input_tokens: 0 },
  modelUsage: {}, permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "git push" } }],
}) + "\\n");
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}

async function readStream(repo: string, stream: TelemetryStream): Promise<JsonRecord[]> {
  await flushTelemetry();
  const text = await readFile(telemetryStreamPath(repo, RUN_ID, stream), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JsonRecord);
}

function runWave(repo: string, deps: WaveDeps = NO_WAIT, dryRun = false) {
  return executeWave(
    waveInputSchema.parse({ runId: RUN_ID, harness: "claude", maxWorkers: 1, dryRun }),
    { repoRoot: repo },
    deps
  );
}

describe("Claude worker telemetry in wave", () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    root = await makeTempDir("loopsync-telemetry-claude-");
    // This suite may itself run inside a Claude worker with telemetry env; clear it.
    const inherited = Object.keys(process.env).filter((key) =>
      /^(OTEL_|CLAUDE_CODE_ENABLE_TELEMETRY|CLAUDE_CODE_ENHANCED_TELEMETRY_BETA|CLAUDE_CODE_OTEL_|LOOPSYNC_TELEMETRY_TOKEN)/.test(key)
    );
    for (const key of ["LOOPSYNC_CLAUDE_BIN", "FAKE_TRANSCRIPT", "CLAUDE_CONFIG_DIR", ...inherited]) {
      saved[key] = process.env[key];
    }
    for (const key of inherited) delete process.env[key];
    process.env.LOOPSYNC_CLAUDE_BIN = await writeFakeHarness(root);
    // Transcripts are copied only from inside the Claude projects directory.
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude-config");
    await mkdir(join(root, "claude-config", "projects", "p"), { recursive: true });
    process.env.FAKE_TRANSCRIPT = join(root, "claude-config", "projects", "p", "transcript.jsonl");
    await writeFile(process.env.FAKE_TRANSCRIPT, `{"text":"token ${SECRET}"}\n`);
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeTempDir(root);
  });

  it("wires env, settings, hooks, OTLP, stream metrics, and transcripts", async () => {
    const repo = await setupRun(root, { content: true });
    const result = await runWave(repo);
    expect(result.passed).toBe(true);

    const workerPath = join(repo, ".loopsync", "worktrees", `${RUN_ID}--T1`);
    const args = JSON.parse(await readFile(`${workerPath}.argv.json`, "utf8")) as string[];
    const env = JSON.parse(await readFile(`${workerPath}.env.json`, "utf8")) as Record<string, string>;
    const settingsPath = join(runDirectory(repo, RUN_ID), "telemetry", "T1-a1.settings.json");
    // The isolated worker gets one per-worker settings file with the telemetry hooks merged in.
    const workerSettingsPath = join(runDirectory(repo, RUN_ID), "mcp", "T1", "claude-worker-settings.json");
    expect(args[args.indexOf("--settings") + 1]).toBe(workerSettingsPath);
    expect(args).not.toContain("--bare");
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    expect((await stat(workerSettingsPath)).mode & 0o777).toBe(0o600);
    const workerSettings = JSON.parse(await readFile(workerSettingsPath, "utf8"));
    // Telemetry hooks present: keep hooks enabled (user hooks are excluded by --setting-sources "").
    expect(workerSettings).toMatchObject({ disableAllHooks: false, autoMemoryEnabled: false });
    expect(workerSettings.hooks).toEqual(JSON.parse(await readFile(settingsPath, "utf8")).hooks);
    const token = env.LOOPSYNC_TELEMETRY_TOKEN;
    expect(token).toMatch(/^[0-9a-f]{16,}$/);
    expect(args.join(" ")).not.toContain(token);
    expect(await readFile(settingsPath, "utf8")).not.toContain(token);
    expect(await readFile(workerSettingsPath, "utf8")).not.toContain(token);
    expect(env).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_TRACES_EXPORTER: "otlp",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_METRIC_EXPORT_INTERVAL: "5000",
      OTEL_LOGS_EXPORT_INTERVAL: "1000",
      CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS: "5000",
      OTEL_LOG_USER_PROMPTS: "1",
      OTEL_LOG_TOOL_DETAILS: "1",
      OTEL_LOG_TOOL_CONTENT: "1",
    });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe(`x-loopsync-token=${token}`);
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe(
      `loopsync.run_id=${RUN_ID},loopsync.task_id=T1,loopsync.attempt=1,loopsync.wave=0`
    );
    expect(await readFile(`${workerPath}.hook-status`, "utf8")).toBe("200:");

    // The combined log keeps stderr; the raw stream has stdout only, redacted.
    const raw = await readFile(
      join(telemetryDirectory(repo, RUN_ID), "raw", "w0-T1-a1.stream.jsonl"),
      "utf8"
    );
    expect(raw).toContain('"type":"result"');
    expect(raw).not.toContain("stderr noise");
    expect(raw).not.toContain(SECRET);

    const attempts = await readStream(repo, "attempts");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      kind: "attempt.metrics",
      role: "builder",
      harness: "claude",
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
      taskId: "T1",
      attempt: 1,
      wave: 0,
      sessionId: "sess-1",
      subtype: "success",
      numTurns: 3,
      totalCostUsd: 0.25,
      cacheHitRate: 0.75,
      permissionDenials: [{ toolName: "Bash", count: 1, toolInputs: [{ command: "git push" }] }],
      parseErrors: 0,
    });

    const hooks = await readStream(repo, "hooks");
    expect(hooks.map((hook) => hook.event)).toEqual(["SessionStart", "SubagentStop"]);
    expect(hooks[0]).toMatchObject({ taskId: "T1", attempt: 1, sessionId: "sess-1" });

    const otel = await readStream(repo, "otel");
    expect(otel.some((record) => record.kind === "otel.log" && record.taskId === "T1")).toBe(true);

    const transcripts = await readdir(join(telemetryDirectory(repo, RUN_ID), "transcripts"));
    expect(transcripts).toEqual(["T1-a1-sess-1.jsonl"]);
    const copied = await readFile(
      join(telemetryDirectory(repo, RUN_ID), "transcripts", "T1-a1-sess-1.jsonl"),
      "utf8"
    );
    expect(copied).toContain("token ");
    expect(copied).not.toContain(SECRET);

    const events = await readStream(repo, "events");
    expect(events.find((event) => event.kind === "transcript.missing")).toMatchObject({
      taskId: "T1",
      source: "agent_transcript_path",
    });
    expect(events.find((event) => event.kind === "wave.end")).toMatchObject({
      passed: true,
      exportErrors: 0,
    });
    const all = (await readFile(join(repo, ".loopsync", "telemetry", RUN_ID, "events.jsonl"), "utf8"));
    expect(all).not.toContain(token);

    // The worker dumped its env to stdout and stderr: no telemetry file and no log has the token.
    const files = [
      ...(await listFiles(join(repo, ".loopsync", "telemetry", RUN_ID))),
      ...(await listFiles(runDirectory(repo, RUN_ID))),
    ];
    const logs = files.filter((file) => file.endsWith(".log"));
    expect(logs.length).toBeGreaterThan(0);
    const combined = (await Promise.all(logs.map((file) => readFile(file, "utf8")))).join("\n");
    expect(combined).toContain("stderr noise");
    expect(combined).toContain("LOOPSYNC_TELEMETRY_TOKEN=[REDACTED");
    expect(combined).toContain("OTEL_EXPORTER_OTLP_HEADERS=[REDACTED");
    expect(raw).toContain('"LOOPSYNC_TELEMETRY_TOKEN":"[REDACTED');
    for (const file of files) {
      expect(await readFile(file, "utf8"), file).not.toContain(token);
    }
  });

  it("drops content env vars and skips transcripts when content is off", async () => {
    const repo = await setupRun(root, {});
    expect((await runWave(repo)).passed).toBe(true);
    const workerPath = join(repo, ".loopsync", "worktrees", `${RUN_ID}--T1`);
    const env = JSON.parse(await readFile(`${workerPath}.env.json`, "utf8")) as Record<string, string>;
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
    expect(env.OTEL_LOG_USER_PROMPTS).toBeUndefined();
    expect(env.OTEL_LOG_TOOL_DETAILS).toBeUndefined();
    expect(env.OTEL_LOG_TOOL_CONTENT).toBeUndefined();
    const attempts = await readStream(repo, "attempts");
    expect(attempts[0]?.permissionDenials).toEqual([{ toolName: "Bash", count: 1 }]);
    await expect(readdir(join(telemetryDirectory(repo, RUN_ID), "transcripts"))).rejects.toThrow();
  });

  it("runs without OTLP and hooks and writes telemetry.degraded when the receiver cannot bind", async () => {
    const repo = await setupRun(root, { content: true });
    const result = await runWave(repo, {
      ...NO_WAIT,
      startTelemetryReceiver: async () => {
        throw new Error("listen EADDRINUSE");
      },
    });
    expect(result.passed).toBe(true);
    const workerPath = join(repo, ".loopsync", "worktrees", `${RUN_ID}--T1`);
    const args = JSON.parse(await readFile(`${workerPath}.argv.json`, "utf8")) as string[];
    const env = JSON.parse(await readFile(`${workerPath}.env.json`, "utf8")) as Record<string, string>;
    // Only the isolation settings: no telemetry hooks, so all hooks are disabled.
    const settings = JSON.parse(await readFile(args[args.indexOf("--settings") + 1] ?? "", "utf8"));
    expect(settings).toEqual({ disableAllHooks: true, autoMemoryEnabled: false });
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
    expect(env.LOOPSYNC_TELEMETRY_TOKEN).toBeUndefined();
    const events = await readStream(repo, "events");
    expect(events.find((event) => event.kind === "telemetry.degraded")).toMatchObject({
      reason: "receiver_bind_failed",
    });
    // Stream metrics still work without the receiver.
    expect((await readStream(repo, "attempts"))[0]).toMatchObject({ subtype: "success" });
  });

  it("writes nothing and adds no env when telemetry is disabled", async () => {
    const repo = await setupRun(root, { enabled: false });
    expect((await runWave(repo)).passed).toBe(true);
    const workerPath = join(repo, ".loopsync", "worktrees", `${RUN_ID}--T1`);
    const args = JSON.parse(await readFile(`${workerPath}.argv.json`, "utf8")) as string[];
    const env = JSON.parse(await readFile(`${workerPath}.env.json`, "utf8")) as Record<string, string>;
    // Only the isolation settings: no telemetry hooks, so all hooks are disabled.
    const settings = JSON.parse(await readFile(args[args.indexOf("--settings") + 1] ?? "", "utf8"));
    expect(settings).toEqual({ disableAllHooks: true, autoMemoryEnabled: false });
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
    await expect(stat(telemetryDirectory(repo, RUN_ID))).rejects.toThrow();
  });

  it("shows the settings path but no token in the dry-run plan", async () => {
    const repo = await setupRun(root, {});
    const result = await runWave(repo, NO_WAIT, true);
    const argv = result.plan[0]?.argv;
    const settingsPath = join(runDirectory(repo, RUN_ID), "mcp", "T1", "claude-worker-settings.json");
    expect(argv?.args[argv.args.indexOf("--settings") + 1]).toBe(settingsPath);
    expect(JSON.stringify(result)).not.toMatch(/LOOPSYNC_TELEMETRY_TOKEN|x-loopsync-token/);
  });
});
