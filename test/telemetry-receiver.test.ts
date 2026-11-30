import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushTelemetry, telemetryStreamPath } from "../src/telemetry/index.js";
import { telemetryIdentitySaltPath } from "../src/telemetry/paths.js";
import {
  startTelemetryReceiver,
  TELEMETRY_RECEIVER_BODY_TIMEOUT_MS,
  TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS,
  TELEMETRY_RECEIVER_MAX_TRANSCRIPTS,
  type TelemetryReceiver,
  type TelemetryReceiverOptions,
} from "../src/telemetry/receiver.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const RUN_ID = "run-1";
const FIXTURES = fileURLToPath(new URL("./fixtures", import.meta.url));

async function fixture(name: string): Promise<string> {
  return readFile(join(FIXTURES, name), "utf8");
}

async function readLines(path: string): Promise<Record<string, unknown>[]> {
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface Captured {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startExportTarget(status = 200): Promise<{ server: Server; url: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(status);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

describe("telemetry receiver", () => {
  let dir: string;
  let receiver: TelemetryReceiver | undefined;
  const servers: Server[] = [];

  beforeEach(async () => {
    dir = await makeTempDir();
  });

  afterEach(async () => {
    await receiver?.close();
    receiver = undefined;
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await flushTelemetry();
    await removeTempDir(dir);
  });

  async function start(extra: Partial<TelemetryReceiverOptions> = {}): Promise<TelemetryReceiver> {
    receiver = await startTelemetryReceiver({ ctx: { repoRoot: dir, runId: RUN_ID, wave: 1 }, ...extra });
    return receiver;
  }

  function post(
    r: TelemetryReceiver,
    path: string,
    body: string | Buffer,
    token: string | null = r.token
  ): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers["x-loopsync-token"] = token;
    return fetch(`${r.url}${path}`, { method: "POST", headers, body });
  }

  const stream = (name: "otel" | "hooks" | "events") => telemetryStreamPath(dir, RUN_ID, name);

  it("listens on 127.0.0.1 with a random port and token", async () => {
    const r = await start();
    const other = await startTelemetryReceiver({ ctx: { repoRoot: dir, runId: RUN_ID } });
    try {
      expect(r.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(r.port).toBeGreaterThan(0);
      expect(r.token).toMatch(/^[0-9a-f]{64}$/);
      expect(other.token).not.toBe(r.token);
      expect(r.hookUrl("T1", 2)).toBe(`${r.url}/hook/T1/2`);
    } finally {
      await other.close();
    }
  });

  it("returns 401 without the token or with a wrong token", async () => {
    const r = await start();
    const body = await fixture("otlp-metrics.json");
    expect((await post(r, "/v1/metrics", body, null)).status).toBe(401);
    expect((await post(r, "/v1/metrics", body, "wrong")).status).toBe(401);
    expect((await post(r, "/hook/T1/1", "{}", null)).status).toBe(401);
    await r.flush();
    expect(await readLines(stream("otel"))).toEqual([]);
    expect(await readLines(stream("hooks"))).toEqual([]);
  });

  it("returns 413 for bodies over 8 MiB", async () => {
    const r = await start();
    const big = Buffer.alloc(8 * 1024 * 1024 + 1, 0x20);
    expect((await post(r, "/v1/logs", big)).status).toBe(413);
    expect((await post(r, "/hook/T1/1", big)).status).toBe(413);
  });

  it("returns 404 for unknown paths and 400 for invalid JSON", async () => {
    const r = await start();
    expect((await post(r, "/v1/profiles", "{}")).status).toBe(404);
    expect((await post(r, "/hook/../1", "{}")).status).toBe(404);
    expect((await post(r, "/hook/T1/zero", "{}")).status).toBe(404);
    expect((await post(r, "/v1/metrics", "not json")).status).toBe(400);
  });

  it("flattens OTLP metric data points into otel.metric records", async () => {
    const r = await start();
    const response = await post(r, "/v1/metrics", await fixture("otlp-metrics.json"));
    expect(response.status).toBe(200);
    await r.flush();
    const records = await readLines(stream("otel"));
    expect(records).toHaveLength(3);
    expect(records.every((record) => record.kind === "otel.metric")).toBe(true);
    expect(records[0]).toMatchObject({
      schema: 1,
      runId: RUN_ID,
      taskId: "T1",
      attempt: 2,
      wave: 1,
      name: "claude_code.token.usage",
      unit: "tokens",
      value: 1234,
      attributes: { type: "input", model: "claude-opus-5-5" },
    });
    expect(records[1]).toMatchObject({ name: "claude_code.token.usage", value: 567 });
    expect(records[2]).toMatchObject({ name: "claude_code.cost.usage", value: 0.42 });
  });

  it("flattens OTLP log records into otel.log records", async () => {
    const r = await start();
    expect((await post(r, "/v1/logs", await fixture("otlp-logs.json"))).status).toBe(200);
    await r.flush();
    const [record] = await readLines(stream("otel"));
    expect(record).toMatchObject({
      kind: "otel.log",
      taskId: "T1",
      attempt: 2,
      wave: 1,
      name: "api_request",
      value: "claude_code.api_request",
      attributes: { model: "claude-opus-5-5", cost_usd: 0.01, duration_ms: 1500, input_tokens: 100 },
    });
  });

  it("flattens OTLP spans into otel.span records", async () => {
    const r = await start();
    expect((await post(r, "/v1/traces", await fixture("otlp-traces.json"))).status).toBe(200);
    await r.flush();
    const [record] = await readLines(stream("otel"));
    expect(record).toMatchObject({
      kind: "otel.span",
      taskId: "T1",
      attempt: 2,
      name: "claude_code.tool",
      value: 250,
      attributes: { tool_name: "Read" },
      traceId: "5b8efff798038103d269b633813fc60c",
    });
  });

  it("writes hook metadata records and answers 2xx with an empty body", async () => {
    const r = await start();
    const toolInput = { file_path: "/repo/src/a.ts", content: "secret body" };
    const payload = {
      session_id: "sess-1",
      transcript_path: "/home/u/.claude/projects/x/sess-1.jsonl",
      cwd: "/repo",
      permission_mode: "acceptEdits",
      hook_event_name: "PostToolUseFailure",
      tool_name: "Write",
      tool_input: toolInput,
      tool_use_id: "toolu_1",
      error: "disk full",
      duration_ms: 42,
    };
    const response = await post(r, "/hook/T1/2", JSON.stringify(payload));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    await r.flush();
    const [record] = await readLines(stream("hooks"));
    const digestSource = JSON.stringify(toolInput);
    expect(record).toMatchObject({
      kind: "hook",
      runId: RUN_ID,
      taskId: "T1",
      attempt: 2,
      wave: 1,
      event: "PostToolUseFailure",
      sessionId: "sess-1",
      toolName: "Write",
      toolUseId: "toolu_1",
      filePaths: ["/repo/src/a.ts"],
      inputDigest: createHash("sha256").update(digestSource).digest("hex"),
      inputBytes: Buffer.byteLength(digestSource),
      durationMs: 42,
      error: "disk full",
      permissionMode: "acceptEdits",
    });
    expect(record).not.toHaveProperty("payload");
    expect(JSON.stringify(record)).not.toContain("secret body");
  });

  it("keeps the full hook payload only when content is on", async () => {
    const r = await start({ content: true });
    const payload = {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "NotebookEdit",
      tool_input: { notebook_path: "/repo/n.ipynb", path: "/repo/dir" },
    };
    await post(r, "/hook/T1/1", JSON.stringify(payload));
    await r.flush();
    const [record] = await readLines(stream("hooks"));
    expect(record).toMatchObject({ payload, filePaths: ["/repo/dir", "/repo/n.ipynb"] });
  });

  it("remembers transcript paths per task and attempt", async () => {
    const r = await start();
    await post(
      r,
      "/hook/T1/1",
      JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart", transcript_path: "/t/s1.jsonl" })
    );
    await post(
      r,
      "/hook/T1/1",
      JSON.stringify({
        session_id: "s1",
        hook_event_name: "SubagentStop",
        transcript_path: "/t/s1.jsonl",
        agent_transcript_path: "/t/agent-a.jsonl",
      })
    );
    await post(
      r,
      "/hook/T2/1",
      JSON.stringify({ session_id: "s2", hook_event_name: "Stop", transcript_path: "/t/s2.jsonl" })
    );
    expect(r.transcripts("T1", 1)).toEqual([
      { sessionId: "s1", path: "/t/s1.jsonl", source: "transcript_path" },
      { sessionId: "s1", path: "/t/agent-a.jsonl", source: "agent_transcript_path" },
    ]);
    expect(r.transcripts("T2", 1)).toEqual([
      { sessionId: "s2", path: "/t/s2.jsonl", source: "transcript_path" },
    ]);
    expect(r.transcripts("T1", 2)).toEqual([]);
  });

  it("redacts secrets in records", async () => {
    const r = await start({ content: true });
    const secret = "ghp_" + "a".repeat(36);
    await post(r, "/hook/T1/1", JSON.stringify({ hook_event_name: "Notification", message: secret }));
    await r.flush();
    await flushTelemetry();
    const raw = await readFile(stream("hooks"), "utf8");
    expect(raw).not.toContain(secret);
  });

  it("forwards accepted OTLP bodies as is to the export endpoint with headers", async () => {
    const target = await startExportTarget();
    servers.push(target.server);
    const r = await start({ export: { endpoint: `${target.url}/`, headers: { authorization: "Bearer x" } } });
    const body = await fixture("otlp-traces.json");
    expect((await post(r, "/v1/traces", body)).status).toBe(200);
    expect((await post(r, "/v1/traces", body, null)).status).toBe(401);
    await r.flush();
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]).toMatchObject({ url: "/v1/traces", body });
    expect(target.requests[0]?.headers.authorization).toBe("Bearer x");
    expect(target.requests[0]?.headers["x-loopsync-token"]).toBeUndefined();
    expect(r.exportErrors()).toBe(0);
  });

  describe("identity attributes", () => {
    const EMAIL = "person@example.com";
    const UUID = "0b5e1c2a-1111-2222-3333-444455556666";
    const ORG = "org-7f3a9c";
    const kv = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const identityAttrs = () => [
      kv("user.email", EMAIL),
      kv("user.account_uuid", UUID),
      kv("organization.id", ORG),
      kv("user.id", "user-abc"),
    ];
    const metricsBody = () =>
      JSON.stringify({
        resourceMetrics: [
          {
            resource: { attributes: [kv("loopsync.task_id", "T1"), ...identityAttrs()] },
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: "claude_code.cost.usage",
                    sum: { dataPoints: [{ asDouble: 0.1, attributes: [kv("model", "m"), ...identityAttrs()] }] },
                  },
                ],
              },
            ],
          },
        ],
      });
    const logsBody = () =>
      JSON.stringify({
        resourceLogs: [
          {
            resource: { attributes: identityAttrs() },
            scopeLogs: [{ logRecords: [{ body: { stringValue: "x" }, attributes: identityAttrs() }] }],
          },
        ],
      });
    const tracesBody = () =>
      JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: identityAttrs() },
            scopeSpans: [{ spans: [{ name: "s", attributes: identityAttrs() }] }],
          },
        ],
      });
    const HASH = /^hmac-sha256:[0-9a-f]{16}$/;

    async function sendAll(content: boolean) {
      const target = await startExportTarget();
      servers.push(target.server);
      const r = await start({ content, export: { endpoint: target.url } });
      expect((await post(r, "/v1/metrics", metricsBody())).status).toBe(200);
      expect((await post(r, "/v1/logs", logsBody())).status).toBe(200);
      expect((await post(r, "/v1/traces", tracesBody())).status).toBe(200);
      await r.flush();
      const otelRaw = await readFile(stream("otel"), "utf8");
      return { target, otelRaw, records: await readLines(stream("otel")) };
    }

    function expectForwardedHashed(requests: Captured[]): void {
      expect(requests).toHaveLength(3);
      const hashes = new Set<string>();
      for (const request of requests) {
        expect(request.body).not.toContain(EMAIL);
        expect(request.body).not.toContain(UUID);
        expect(request.body).not.toContain(ORG);
        expect(request.body).not.toContain("user-abc");
        for (const match of request.body.matchAll(/"key":"user\.email","value":\{"stringValue":"([^"]+)"\}/g)) {
          expect(match[1]).toMatch(HASH);
          hashes.add(match[1] as string);
        }
      }
      expect(hashes.size).toBe(1);
      // Other attributes are unchanged.
      expect(requests[0]?.body).toContain(JSON.stringify(kv("model", "m")));
      expect(requests[0]?.body).toContain(JSON.stringify(kv("loopsync.task_id", "T1")));
    }

    it("hashes identity values in otel.jsonl and the export body when content is off", async () => {
      const { target, otelRaw, records } = await sendAll(false);
      for (const secret of [EMAIL, UUID, ORG, "user-abc"]) expect(otelRaw).not.toContain(secret);
      expect(records).toHaveLength(3);
      const emailHashes = new Set<unknown>();
      for (const record of records) {
        const attributes = record.attributes as Record<string, unknown>;
        const resource = record.resource as Record<string, unknown>;
        for (const key of ["user.email", "user.account_uuid", "organization.id", "user.id"]) {
          expect(attributes[key]).toMatch(HASH);
          expect(resource[key]).toMatch(HASH);
        }
        emailHashes.add(attributes["user.email"]);
        emailHashes.add(resource["user.email"]);
      }
      expect(emailHashes.size).toBe(1);
      expect(records[0]).toMatchObject({ attributes: { model: "m" }, resource: { "loopsync.task_id": "T1" } });
      expectForwardedHashed(target.requests);
      // The local hash and the export hash of the same input are the same.
      expect(target.requests[0]?.body).toContain(String([...emailHashes][0]));
    });

    it("keeps raw identity values in otel.jsonl with content on, still hashed for export", async () => {
      const { target, records } = await sendAll(true);
      for (const record of records) {
        expect(record.attributes).toMatchObject({ "user.email": EMAIL, "user.account_uuid": UUID, "organization.id": ORG });
        expect(record.resource).toMatchObject({ "user.email": EMAIL, "organization.id": ORG });
      }
      expectForwardedHashed(target.requests);
    });

    it("creates a 0600 salt file once and reuses it across receivers", async () => {
      const first = await start();
      const saltPath = telemetryIdentitySaltPath(dir);
      const salt = await readFile(saltPath);
      expect(salt).toHaveLength(32);
      expect((await stat(saltPath)).mode & 0o777).toBe(0o600);
      await post(first, "/v1/metrics", metricsBody());
      await first.flush();
      await first.close();
      const second = await start();
      await post(second, "/v1/metrics", metricsBody());
      await second.flush();
      expect(await readFile(saltPath)).toEqual(salt);
      const records = await readLines(stream("otel"));
      expect(records).toHaveLength(2);
      const a = (records[0]?.attributes as Record<string, unknown>)["user.email"];
      const b = (records[1]?.attributes as Record<string, unknown>)["user.email"];
      expect(a).toMatch(HASH);
      expect(a).toBe(b);
    });
  });

  it("counts export failures without retry and still accepts the data", async () => {
    const target = await startExportTarget(500);
    servers.push(target.server);
    const r = await start({ export: { endpoint: target.url } });
    expect((await post(r, "/v1/metrics", await fixture("otlp-metrics.json"))).status).toBe(200);
    await r.flush();
    expect(target.requests).toHaveLength(1);
    expect(r.exportErrors()).toBe(1);
    await r.close();

    const down = await start({ export: { endpoint: "http://127.0.0.1:1" } });
    expect((await post(down, "/v1/logs", await fixture("otlp-logs.json"))).status).toBe(200);
    await down.flush();
    expect(down.exportErrors()).toBe(1);
  });

  it("sends no outbound request without an endpoint", async () => {
    const target = await startExportTarget();
    servers.push(target.server);
    let calls = 0;
    const r = await start({
      fetchImpl: (async (...args: Parameters<typeof fetch>) => {
        calls += 1;
        return fetch(...args);
      }) as typeof fetch,
    });
    await post(r, "/v1/metrics", await fixture("otlp-metrics.json"));
    await r.flush();
    expect(calls).toBe(0);
    expect(target.requests).toHaveLength(0);
  });

  it("close() is safe to call more than once and stops the server", async () => {
    const r = await start();
    const url = r.url;
    await r.close();
    await r.close();
    await expect(fetch(`${url}/v1/metrics`, { method: "POST", body: "{}" })).rejects.toThrow();
  });

  /** Open a raw socket that sends headers and half the declared body, then stalls. */
  async function stallMidBody(r: TelemetryReceiver): Promise<{ socket: Socket; closed: Promise<string> }> {
    const socket = connect(r.port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("utf8");
    });
    socket.on("error", () => undefined);
    const closed = new Promise<string>((resolve) => socket.once("close", () => resolve(received)));
    socket.write(
      `POST /hook/T1/1 HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n` +
        `x-loopsync-token: ${r.token}\r\ncontent-length: 100\r\n\r\n{"session_id":`
    );
    await waitUntilRequestOpen(r);
    return { socket, closed };
  }

  /**
   * Wait until the receiver holds the stalled request open: `flush()` waits on every request in
   * progress, so it stops settling at once when the server has started to read the body.
   */
  async function waitUntilRequestOpen(r: TelemetryReceiver): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      // Yield to the event loop so the server can read the socket.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const open = await Promise.race([
        r.flush().then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 50)),
      ]);
      if (open) return;
    }
    throw new Error("the receiver never opened the stalled request");
  }

  it("uses a 10 s body timeout, a 15 s close cap, and 64 transcript paths", () => {
    expect(TELEMETRY_RECEIVER_BODY_TIMEOUT_MS).toBe(10_000);
    expect(TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS).toBe(15_000);
    expect(TELEMETRY_RECEIVER_MAX_TRANSCRIPTS).toBe(64);
  });

  it("answers 408 and closes the socket when a body stalls past the timeout", async () => {
    const r = await start({ bodyTimeoutMs: 400 });
    const startedAt = Date.now();
    const { closed } = await stallMidBody(r);
    const response = await closed;
    const elapsed = Date.now() - startedAt;
    expect(response).toMatch(/^HTTP\/1\.1 408 /);
    // Only one response, and it is the 408 (not a 400 from the dropped socket).
    expect(response.match(/HTTP\/1\.1 /g)).toHaveLength(1);
    // The 408 comes at the body timeout, and the socket closes soon after it.
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(1300);
    await r.flush();
    expect(await readLines(stream("hooks"))).toEqual([]);
    expect(r.transcripts("T1", 1)).toEqual([]);
  });

  it("close() settles within 15 s when a client stalls mid-body", async () => {
    const r = await start();
    const { closed } = await stallMidBody(r);
    const startedAt = Date.now();
    await r.close();
    expect(Date.now() - startedAt).toBeLessThan(TELEMETRY_RECEIVER_CLOSE_TIMEOUT_MS);
    await closed;
  }, 20_000);

  it("close() settles at the close cap while a client stalls mid-body", async () => {
    // The body timeout is far away, so only the close cap can end close().
    const r = await start({ bodyTimeoutMs: 10_000, closeTimeoutMs: 300 });
    const { closed } = await stallMidBody(r);
    let settled = false;
    const startedAt = Date.now();
    const closing = r.close().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Still open half way to the cap: close() waits on the stalled request.
    expect(settled).toBe(false);
    await closing;
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(900);
    // The cap also drops the stalled socket, with no 408 reply.
    expect(await closed).toBe("");
  });

  it("close() gives up at the close cap when an export forward hangs", async () => {
    const hanging = createServer(() => undefined);
    servers.push(hanging);
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const { port } = hanging.address() as AddressInfo;
    const r = await start({
      export: { endpoint: `http://127.0.0.1:${port}` },
      exportTimeoutMs: 60_000,
      closeTimeoutMs: 300,
    });
    expect((await post(r, "/v1/logs", JSON.stringify({ resourceLogs: [] }))).status).toBe(200);
    const startedAt = Date.now();
    await r.close();
    expect(Date.now() - startedAt).toBeLessThan(5000);
    hanging.closeAllConnections();
  });

  it("remembers at most 64 transcript paths per task and attempt", async () => {
    const r = await start();
    for (let index = 0; index < 70; index += 1) {
      const response = await post(
        r,
        "/hook/T1/1",
        JSON.stringify({ session_id: "s1", hook_event_name: "Stop", transcript_path: `/t/${index}.jsonl` })
      );
      expect(response.status).toBe(200);
    }
    const seen = r.transcripts("T1", 1);
    expect(seen).toHaveLength(TELEMETRY_RECEIVER_MAX_TRANSCRIPTS);
    expect(seen[0]?.path).toBe("/t/0.jsonl");
    expect(seen.at(-1)?.path).toBe("/t/63.jsonl");
    expect(r.transcripts("T1", 2)).toEqual([]);
  });

  it("rejects when the port cannot bind", async () => {
    const r = await start();
    await expect(
      startTelemetryReceiver({ ctx: { repoRoot: dir, runId: RUN_ID }, port: r.port })
    ).rejects.toThrow();
  });
});
