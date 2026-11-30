import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_TELEMETRY_HOOK_EVENTS,
  buildClaudeTelemetryEnv,
  writeClaudeTelemetrySettings,
} from "../src/telemetry/claude-config.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const TOKEN = "tok-abc123secret";

const BASE_ENV = {
  endpoint: "http://127.0.0.1:43123",
  token: TOKEN,
  runId: "run-1",
  taskId: "T3",
  attempt: 2,
  wave: 1,
};

describe("buildClaudeTelemetryEnv", () => {
  it("returns exactly the AC-3 vars without content", () => {
    const env = buildClaudeTelemetryEnv({ ...BASE_ENV, content: false });
    expect(env).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_TRACES_EXPORTER: "otlp",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:43123",
      OTEL_EXPORTER_OTLP_HEADERS: `x-loopsync-token=${TOKEN}`,
      OTEL_METRIC_EXPORT_INTERVAL: "5000",
      OTEL_LOGS_EXPORT_INTERVAL: "1000",
      CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS: "5000",
      LOOPSYNC_TELEMETRY_TOKEN: TOKEN,
      OTEL_RESOURCE_ATTRIBUTES:
        "loopsync.run_id=run-1,loopsync.task_id=T3,loopsync.attempt=2,loopsync.wave=1",
    });
  });

  it("adds the content vars only when content is true", () => {
    const env = buildClaudeTelemetryEnv({ ...BASE_ENV, content: true });
    expect(env.OTEL_LOG_USER_PROMPTS).toBe("1");
    expect(env.OTEL_LOG_TOOL_DETAILS).toBe("1");
    expect(env.OTEL_LOG_TOOL_CONTENT).toBe("1");
    const without = buildClaudeTelemetryEnv({ ...BASE_ENV, content: false });
    expect(Object.keys(env).sort()).toEqual(
      [...Object.keys(without), "OTEL_LOG_USER_PROMPTS", "OTEL_LOG_TOOL_DETAILS", "OTEL_LOG_TOOL_CONTENT"].sort()
    );
  });

  it("strips a trailing slash from the endpoint and encodes resource values", () => {
    const env = buildClaudeTelemetryEnv({
      ...BASE_ENV,
      endpoint: "http://127.0.0.1:43123/",
      taskId: "T 1,x=y",
      content: false,
    });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://127.0.0.1:43123");
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toContain("loopsync.task_id=T%201%2Cx%3Dy");
  });
});

describe("writeClaudeTelemetrySettings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("writes http hooks for all 14 events with mode 0600 and no token", async () => {
    const path = join(dir, "telemetry", "T3-a2.settings.json");
    await writeClaudeTelemetrySettings(path, {
      baseUrl: "http://127.0.0.1:43123",
      taskId: "T3",
      attempt: 2,
    });

    const info = await stat(path);
    expect(info.mode & 0o777).toBe(0o600);

    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain(TOKEN);
    const settings = JSON.parse(raw) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks).sort()).toEqual([...CLAUDE_TELEMETRY_HOOK_EVENTS].sort());
    expect(CLAUDE_TELEMETRY_HOOK_EVENTS).toHaveLength(14);
    for (const event of CLAUDE_TELEMETRY_HOOK_EVENTS) {
      expect(settings.hooks[event]).toEqual([
        {
          hooks: [
            {
              type: "http",
              url: "http://127.0.0.1:43123/hook/T3/2",
              timeout: 5,
              headers: { "x-loopsync-token": "$LOOPSYNC_TELEMETRY_TOKEN" },
              allowedEnvVars: ["LOOPSYNC_TELEMETRY_TOKEN"],
              onFailure: "continue",
            },
          ],
        },
      ]);
    }
  });

  it("resets the mode to 0600 when the file already exists", async () => {
    const path = join(dir, "existing.settings.json");
    await writeFile(path, "{}", { mode: 0o644 });
    await writeClaudeTelemetrySettings(path, { baseUrl: "http://127.0.0.1:1", taskId: "T1", attempt: 1 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
