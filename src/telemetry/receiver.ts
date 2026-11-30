import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hashOtlpIdentity, loadIdentitySalt } from "./identity.js";
import {
  appendTelemetry,
  childTelemetryContext,
  type TelemetryContext,
  type TelemetryFields,
} from "./writer.js";

/** Largest accepted request body. Larger bodies get 413. */
export const TELEMETRY_RECEIVER_MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Timeout for one export forward. There is no retry. */
export const TELEMETRY_EXPORT_TIMEOUT_MS = 5000;
/** A request body that is not complete in this time gets 408 and its socket is closed. */
export const TELEMETRY_RECEIVER_BODY_TIMEOUT_MS = 10_000;
/** `close()` settles within this time, even when a client stalls mid-body. */
export const TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS = 15_000;
/** Most transcript paths remembered per task and attempt; later new paths are dropped. */
export const TELEMETRY_RECEIVER_MAX_TRANSCRIPTS = 64;
/** Request header that must carry the per-receiver token. */
export const TELEMETRY_TOKEN_HEADER = "x-loopsync-token";

export type OtlpSignal = "metrics" | "logs" | "traces";

export interface TelemetryExportTarget {
  readonly endpoint?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TelemetryReceiverOptions {
  /** Run context (repoRoot, runId, wave). Task and attempt come from each request. */
  readonly ctx: TelemetryContext;
  /** `telemetry.content`: keep full hook payloads and raw identity attributes in otel.jsonl. */
  readonly content?: boolean;
  /**
   * `telemetry.export`: forward OTLP bodies when `endpoint` is set. Identity attributes are
   * always hashed; a body without them is forwarded byte for byte.
   */
  readonly export?: TelemetryExportTarget | null;
  /** Token for tests; a random one is made when absent. */
  readonly token?: string;
  readonly host?: string;
  readonly port?: number;
  readonly maxBodyBytes?: number;
  readonly exportTimeoutMs?: number;
  /** Tests only; default `TELEMETRY_RECEIVER_BODY_TIMEOUT_MS`. */
  readonly bodyTimeoutMs?: number;
  /** Tests only; default `TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS`. */
  readonly closeTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface SeenTranscript {
  readonly sessionId?: string;
  readonly path: string;
  readonly source: "transcript_path" | "agent_transcript_path";
}

export interface TelemetryReceiver {
  /** Base URL, for example `http://127.0.0.1:43123`. Use as OTEL_EXPORTER_OTLP_ENDPOINT. */
  readonly url: string;
  readonly port: number;
  /** Random per-receiver token. Never log it or put it in argv. */
  readonly token: string;
  /** URL for HTTP hooks of one task attempt. */
  hookUrl(taskId: string, attempt: number): string;
  /** Transcript paths seen in hook payloads for one task attempt. */
  transcripts(taskId: string, attempt: number): SeenTranscript[];
  /** Count of failed export forwards. */
  exportErrors(): number;
  /** Wait for pending record writes and export forwards. */
  flush(): Promise<void>;
  /** Stop the server. Safe to call more than once. Never throws. */
  close(): Promise<void>;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const HOOK_PATH = /^\/hook\/([^/]+)\/([^/]+)\/?$/;
const OTLP_PATH = /^\/v1\/(metrics|logs|traces)\/?$/;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// OTLP JSON flattening

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Convert an OTLP AnyValue to a plain JSON value. */
export function otlpAnyValue(value: unknown): unknown {
  if (!isObject(value)) return value ?? null;
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) return toNumber(value.intValue) ?? value.intValue;
  if ("doubleValue" in value) return toNumber(value.doubleValue) ?? value.doubleValue;
  if ("bytesValue" in value) return value.bytesValue;
  if ("arrayValue" in value) {
    return asArray(isObject(value.arrayValue) ? value.arrayValue.values : undefined).map(otlpAnyValue);
  }
  if ("kvlistValue" in value) {
    return otlpAttributes(isObject(value.kvlistValue) ? value.kvlistValue.values : undefined);
  }
  return null;
}

/** Convert an OTLP KeyValue list to a plain object. */
export function otlpAttributes(list: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of asArray(list)) {
    if (isObject(item) && typeof item.key === "string") out[item.key] = otlpAnyValue(item.value);
  }
  return out;
}

interface ResourceIdentity {
  readonly taskId?: string;
  readonly attempt?: number;
  readonly wave?: number;
}

function resourceIdentity(attributes: Record<string, unknown>): ResourceIdentity {
  const taskId = attributes["loopsync.task_id"];
  const attempt = toNumber(attributes["loopsync.attempt"]);
  const wave = toNumber(attributes["loopsync.wave"]);
  return {
    ...(typeof taskId === "string" && taskId !== "" ? { taskId } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(wave !== undefined ? { wave } : {}),
  };
}

export interface FlattenedOtlpRecord {
  readonly kind: "otel.metric" | "otel.log" | "otel.span";
  readonly identity: ResourceIdentity;
  readonly fields: TelemetryFields;
}

function resourceOf(entry: JsonObject): Record<string, unknown> {
  return otlpAttributes(isObject(entry.resource) ? entry.resource.attributes : undefined);
}

function scopeName(scope: JsonObject): string | undefined {
  return isObject(scope.scope) && typeof scope.scope.name === "string" ? scope.scope.name : undefined;
}

const METRIC_SHAPES = ["sum", "gauge", "histogram", "exponentialHistogram", "summary"] as const;

function flattenMetrics(body: JsonObject): FlattenedOtlpRecord[] {
  const out: FlattenedOtlpRecord[] = [];
  for (const rm of asArray(body.resourceMetrics)) {
    if (!isObject(rm)) continue;
    const resource = resourceOf(rm);
    const identity = resourceIdentity(resource);
    for (const sm of asArray(rm.scopeMetrics)) {
      if (!isObject(sm)) continue;
      const scope = scopeName(sm);
      for (const metric of asArray(sm.metrics)) {
        if (!isObject(metric)) continue;
        for (const shape of METRIC_SHAPES) {
          const data = metric[shape];
          if (!isObject(data)) continue;
          for (const point of asArray(data.dataPoints)) {
            if (!isObject(point)) continue;
            const value =
              toNumber(point.asDouble) ?? toNumber(point.asInt) ?? toNumber(point.sum) ?? null;
            const fields: TelemetryFields = {
              name: metric.name,
              metricType: shape,
              value,
              attributes: otlpAttributes(point.attributes),
              resource,
            };
            if (typeof metric.unit === "string" && metric.unit) fields.unit = metric.unit;
            if (scope) fields.scope = scope;
            if (point.count !== undefined) fields.count = toNumber(point.count);
            if (point.timeUnixNano !== undefined) fields.timeUnixNano = String(point.timeUnixNano);
            out.push({ kind: "otel.metric", identity, fields });
          }
        }
      }
    }
  }
  return out;
}

function flattenLogs(body: JsonObject): FlattenedOtlpRecord[] {
  const out: FlattenedOtlpRecord[] = [];
  for (const rl of asArray(body.resourceLogs)) {
    if (!isObject(rl)) continue;
    const resource = resourceOf(rl);
    const identity = resourceIdentity(resource);
    for (const sl of asArray(rl.scopeLogs)) {
      if (!isObject(sl)) continue;
      const scope = scopeName(sl);
      for (const log of asArray(sl.logRecords)) {
        if (!isObject(log)) continue;
        const attributes = otlpAttributes(log.attributes);
        const value = otlpAnyValue(log.body);
        const eventName = attributes["event.name"];
        const name =
          typeof log.eventName === "string" && log.eventName
            ? log.eventName
            : typeof eventName === "string"
              ? eventName
              : typeof value === "string"
                ? value
                : null;
        const fields: TelemetryFields = { name, value, attributes, resource };
        if (scope) fields.scope = scope;
        if (typeof log.severityText === "string") fields.severity = log.severityText;
        if (log.timeUnixNano !== undefined) fields.timeUnixNano = String(log.timeUnixNano);
        out.push({ kind: "otel.log", identity, fields });
      }
    }
  }
  return out;
}

/** Nanosecond timestamps exceed float precision, so subtract them as BigInt. */
function spanDurationMs(start: unknown, end: unknown): number | null {
  try {
    if (
      (typeof start !== "string" && typeof start !== "number") ||
      (typeof end !== "string" && typeof end !== "number")
    ) {
      return null;
    }
    const nanos = BigInt(end) - BigInt(start);
    return nanos > 0n ? Number(nanos) / 1e6 : 0;
  } catch {
    return null;
  }
}

function flattenTraces(body: JsonObject): FlattenedOtlpRecord[] {
  const out: FlattenedOtlpRecord[] = [];
  for (const rs of asArray(body.resourceSpans)) {
    if (!isObject(rs)) continue;
    const resource = resourceOf(rs);
    const identity = resourceIdentity(resource);
    for (const ss of asArray(rs.scopeSpans)) {
      if (!isObject(ss)) continue;
      const scope = scopeName(ss);
      for (const span of asArray(ss.spans)) {
        if (!isObject(span)) continue;
        const durationMs = spanDurationMs(span.startTimeUnixNano, span.endTimeUnixNano);
        const fields: TelemetryFields = {
          name: span.name,
          value: durationMs,
          attributes: otlpAttributes(span.attributes),
          resource,
          traceId: span.traceId,
          spanId: span.spanId,
        };
        if (typeof span.parentSpanId === "string" && span.parentSpanId) {
          fields.parentSpanId = span.parentSpanId;
        }
        if (scope) fields.scope = scope;
        if (isObject(span.status)) fields.status = span.status;
        out.push({ kind: "otel.span", identity, fields });
      }
    }
  }
  return out;
}

/** Flatten one OTLP http/json request body into otel.jsonl records. */
export function flattenOtlp(signal: OtlpSignal, body: unknown): FlattenedOtlpRecord[] {
  if (!isObject(body)) return [];
  if (signal === "metrics") return flattenMetrics(body);
  if (signal === "logs") return flattenLogs(body);
  return flattenTraces(body);
}

// ---------------------------------------------------------------------------
// Hooks

const FILE_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

function stringField(body: JsonObject, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Build the hooks.jsonl fields for one hook payload. */
export function hookRecordFields(
  body: JsonObject,
  rawBytes: number,
  content: boolean
): TelemetryFields {
  const toolInput = body.tool_input;
  const filePaths: string[] = [];
  if (isObject(toolInput)) {
    for (const key of FILE_PATH_KEYS) {
      const value = toolInput[key];
      if (typeof value === "string" && value !== "" && !filePaths.includes(value)) {
        filePaths.push(value);
      }
    }
  }
  const digestSource = toolInput === undefined ? JSON.stringify(body) : JSON.stringify(toolInput);
  const fields: TelemetryFields = {
    event: stringField(body, "hook_event_name") ?? null,
    sessionId: stringField(body, "session_id") ?? null,
    toolName: stringField(body, "tool_name") ?? null,
    toolUseId: stringField(body, "tool_use_id") ?? null,
    filePaths,
    inputDigest: createHash("sha256").update(digestSource ?? "").digest("hex"),
    inputBytes: toolInput === undefined ? rawBytes : Buffer.byteLength(digestSource ?? ""),
    durationMs: toNumber(body.duration_ms) ?? null,
    error: body.error === undefined || body.error === null ? null : String(body.error),
    permissionMode: stringField(body, "permission_mode") ?? null,
  };
  if (content) fields.payload = body;
  return fields;
}

// ---------------------------------------------------------------------------
// Server

function tokenMatches(expected: Buffer, header: string | string[] | undefined): boolean {
  if (typeof header !== "string") return false;
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function readBody(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      reject(new HttpError(413, "body too large"));
      return;
    }
    // A client that stalls mid-body gets 408 and its socket closed after the reply.
    const timer = setTimeout(() => reject(new HttpError(408, "request body timeout")), timeoutMs);
    timer.unref();
    req.once("close", () => {
      clearTimeout(timer);
      if (!req.complete) reject(new HttpError(400, "request aborted"));
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      if (tooLarge) reject(new HttpError(413, "body too large"));
      else resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function send(res: ServerResponse, status: number, body?: string): void {
  if (res.headersSent) return;
  if (status >= 400 && status !== 404) res.setHeader("connection", "close");
  if (body === undefined) {
    res.writeHead(status, { "content-length": "0" });
    res.end();
  } else {
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
  }
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

/**
 * Start the in-process telemetry receiver on 127.0.0.1 with a random port and token.
 * Rejects when the port cannot bind, so the caller can degrade telemetry.
 */
export async function startTelemetryReceiver(
  options: TelemetryReceiverOptions
): Promise<TelemetryReceiver> {
  const token = options.token ?? randomBytes(32).toString("hex");
  const expected = Buffer.from(token);
  const maxBodyBytes = options.maxBodyBytes ?? TELEMETRY_RECEIVER_MAX_BODY_BYTES;
  const exportTimeoutMs = options.exportTimeoutMs ?? TELEMETRY_EXPORT_TIMEOUT_MS;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? TELEMETRY_RECEIVER_BODY_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const content = options.content === true;
  const endpoint = options.export?.endpoint?.replace(/\/+$/, "");
  const exportHeaders = options.export?.headers ?? {};
  const host = options.host ?? "127.0.0.1";
  const identitySalt = await loadIdentitySalt(options.ctx.repoRoot);

  const pending = new Set<Promise<unknown>>();
  const seen = new Map<string, Map<string, SeenTranscript>>();
  let exportErrorCount = 0;

  const track = (promise: Promise<unknown>): void => {
    const guarded = promise.catch(() => undefined);
    pending.add(guarded);
    void guarded.then(() => pending.delete(guarded));
  };

  const forward = (signal: OtlpSignal, raw: Buffer): void => {
    if (!endpoint) return;
    track(
      (async () => {
        try {
          const response = await fetchImpl(`${endpoint}/v1/${signal}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...exportHeaders },
            body: new Uint8Array(raw),
            signal: AbortSignal.timeout(exportTimeoutMs),
          });
          if (!response.ok) exportErrorCount += 1;
          await response.body?.cancel().catch(() => undefined);
        } catch {
          exportErrorCount += 1;
        }
      })()
    );
  };

  const handleOtlp = async (signal: OtlpSignal, raw: Buffer, res: ServerResponse): Promise<void> => {
    const body = parseJson(raw);
    // Identity attributes are always hashed in the export body; local records keep them raw
    // only with `telemetry.content`.
    const hashed = hashOtlpIdentity(identitySalt, body);
    const writes = flattenOtlp(signal, content ? body : hashed).map((record) =>
      appendTelemetry(childTelemetryContext(options.ctx, record.identity), "otel", record.kind, record.fields)
    );
    forward(signal, hashed === body ? raw : Buffer.from(JSON.stringify(hashed)));
    await Promise.all(writes);
    send(res, 200, "{}");
  };

  const handleHook = async (
    taskId: string,
    attempt: number,
    raw: Buffer,
    res: ServerResponse
  ): Promise<void> => {
    const body = parseJson(raw);
    if (!isObject(body)) throw new HttpError(400, "hook body must be an object");
    const sessionId = stringField(body, "session_id");
    const key = `${taskId}\u0000${attempt}`;
    for (const source of ["transcript_path", "agent_transcript_path"] as const) {
      const path = stringField(body, source);
      if (!path) continue;
      let entries = seen.get(key);
      if (!entries) {
        entries = new Map();
        seen.set(key, entries);
      }
      if (!entries.has(path) && entries.size < TELEMETRY_RECEIVER_MAX_TRANSCRIPTS) {
        entries.set(path, { path, source, ...(sessionId ? { sessionId } : {}) });
      }
    }
    await appendTelemetry(
      childTelemetryContext(options.ctx, { taskId, attempt }),
      "hooks",
      "hook",
      hookRecordFields(body, raw.length, content)
    );
    // An empty 2xx body tells Claude Code the hook succeeded with no decision.
    send(res, 200);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const otlp = OTLP_PATH.exec(pathname);
    const hook = otlp ? null : HOOK_PATH.exec(pathname);
    if (!otlp && !hook) throw new HttpError(404, "not found");
    if (req.method !== "POST") throw new HttpError(405, "method not allowed");
    if (!tokenMatches(expected, req.headers[TELEMETRY_TOKEN_HEADER])) {
      throw new HttpError(401, "unauthorized");
    }
    if (otlp) {
      const contentType = req.headers["content-type"] ?? "";
      if (contentType && !contentType.toLowerCase().includes("json")) {
        throw new HttpError(415, "only OTLP http/json is supported");
      }
      const raw = await readBody(req, maxBodyBytes, bodyTimeoutMs);
      await handleOtlp(otlp[1] as OtlpSignal, raw, res);
      return;
    }
    const [, taskId = "", attemptText = ""] = hook ?? [];
    const attempt = Number(attemptText);
    if (!SAFE_SEGMENT.test(taskId) || !Number.isInteger(attempt) || attempt < 1) {
      throw new HttpError(404, "invalid hook path");
    }
    const raw = await readBody(req, maxBodyBytes, bodyTimeoutMs);
    await handleHook(taskId, attempt, raw, res);
  };

  const server: Server = createServer((req, res) => {
    const work = handle(req, res).catch((error: unknown) => {
      if (!(error instanceof HttpError)) req.resume();
      send(res, error instanceof HttpError ? error.status : 500);
      if (error instanceof HttpError && error.status === 408) {
        // The body never finished: drop the socket once the 408 is out (or at once if it stalls).
        const drop = (): void => {
          req.socket.destroy();
        };
        res.once("finish", drop);
        setTimeout(drop, 1000).unref();
      }
    });
    track(work);
  });
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  server.on("error", () => {
    // Late server errors never reach the wave.
  });

  const port = (server.address() as AddressInfo).port;
  const url = `http://${host}:${port}`;
  let closing: Promise<void> | undefined;

  const flush = async (): Promise<void> => {
    while (pending.size > 0) await Promise.all([...pending]);
  };

  return {
    url,
    port,
    token,
    hookUrl: (taskId, attempt) =>
      `${url}/hook/${encodeURIComponent(taskId)}/${encodeURIComponent(String(attempt))}`,
    transcripts: (taskId, attempt) => [...(seen.get(`${taskId}\u0000${attempt}`)?.values() ?? [])],
    exportErrors: () => exportErrorCount,
    flush,
    close: () => {
      const shutdown = async (): Promise<void> => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections();
            setTimeout(() => {
              server.closeAllConnections();
            }, 1000).unref();
          });
        } catch {
          // Already closed.
        }
        await flush().catch(() => undefined);
      };
      closing ??= new Promise<void>((resolve) => {
        // Bounded: a stalled request or export never holds the wave open.
        const cap = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, closeTimeoutMs);
        cap.unref();
        void shutdown().finally(() => {
          clearTimeout(cap);
          resolve();
        });
      });
      return closing;
    },
  };
}
