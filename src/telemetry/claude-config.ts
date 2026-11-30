import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Header that carries the per-wave receiver token. */
export const TELEMETRY_TOKEN_HEADER = "x-loopsync-token";

/** Env var that holds the per-wave receiver token in each Claude worker. */
export const TELEMETRY_TOKEN_ENV = "LOOPSYNC_TELEMETRY_TOKEN";

/** Claude Code hook events that loopsync records (SPEC AC-4). */
export const CLAUDE_TELEMETRY_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "Notification",
  "SessionEnd",
] as const;

export type ClaudeTelemetryHookEvent = (typeof CLAUDE_TELEMETRY_HOOK_EVENTS)[number];

export interface ClaudeTelemetryEnvOptions {
  /** Receiver base URL, e.g. `http://127.0.0.1:43123`. */
  endpoint: string;
  /** Random per-wave token. */
  token: string;
  runId: string;
  taskId: string;
  attempt: number;
  wave: number;
  /** `telemetry.content`: also log prompts, tool details, and tool content. */
  content: boolean;
}

/** Percent-encode a value for OTEL_RESOURCE_ATTRIBUTES / OTEL_EXPORTER_OTLP_HEADERS (W3C baggage). */
function encodeOtelValue(value: string): string {
  return encodeURIComponent(value);
}

/** Env vars for a Claude Code worker that sends OTLP data to the loopsync receiver (SPEC AC-3). */
export function buildClaudeTelemetryEnv(options: ClaudeTelemetryEnvOptions): Record<string, string> {
  const endpoint = options.endpoint.replace(/\/+$/, "");
  const resource = [
    ["loopsync.run_id", options.runId],
    ["loopsync.task_id", options.taskId],
    ["loopsync.attempt", String(options.attempt)],
    ["loopsync.wave", String(options.wave)],
  ]
    .map(([key, value]) => `${key}=${encodeOtelValue(value)}`)
    .join(",");

  const env: Record<string, string> = {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_TRACES_EXPORTER: "otlp",
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: `${TELEMETRY_TOKEN_HEADER}=${encodeOtelValue(options.token)}`,
    OTEL_METRIC_EXPORT_INTERVAL: "5000",
    OTEL_LOGS_EXPORT_INTERVAL: "1000",
    CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS: "5000",
    [TELEMETRY_TOKEN_ENV]: options.token,
    OTEL_RESOURCE_ATTRIBUTES: resource,
  };
  if (options.content) {
    env.OTEL_LOG_USER_PROMPTS = "1";
    env.OTEL_LOG_TOOL_DETAILS = "1";
    env.OTEL_LOG_TOOL_CONTENT = "1";
  }
  return env;
}

export interface ClaudeTelemetrySettingsOptions {
  /** Receiver base URL, e.g. `http://127.0.0.1:43123`. */
  baseUrl: string;
  taskId: string;
  attempt: number;
}

export interface ClaudeHttpHook {
  type: "http";
  url: string;
  timeout: number;
  headers: Record<string, string>;
  allowedEnvVars: string[];
  onFailure: "continue";
}

export interface ClaudeTelemetrySettings {
  hooks: Record<ClaudeTelemetryHookEvent, { hooks: ClaudeHttpHook[] }[]>;
}

/** Settings JSON with one HTTP hook per event (SPEC AC-4). The token is an env reference only. */
export function buildClaudeTelemetrySettings(
  options: ClaudeTelemetrySettingsOptions
): ClaudeTelemetrySettings {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/hook/${encodeURIComponent(options.taskId)}/${options.attempt}`;
  const hooks = {} as ClaudeTelemetrySettings["hooks"];
  for (const event of CLAUDE_TELEMETRY_HOOK_EVENTS) {
    hooks[event] = [
      {
        hooks: [
          {
            type: "http",
            url,
            timeout: 5,
            headers: { [TELEMETRY_TOKEN_HEADER]: `$${TELEMETRY_TOKEN_ENV}` },
            allowedEnvVars: [TELEMETRY_TOKEN_ENV],
            onFailure: "continue",
          },
        ],
      },
    ];
  }
  return { hooks };
}

/** Write the hooks settings file with mode 0600 and return the settings it wrote. */
export async function writeClaudeTelemetrySettings(
  path: string,
  options: ClaudeTelemetrySettingsOptions
): Promise<ClaudeTelemetrySettings> {
  const settings = buildClaudeTelemetrySettings(options);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  // writeFile applies the mode only when it creates the file.
  await chmod(path, 0o600);
  return settings;
}
