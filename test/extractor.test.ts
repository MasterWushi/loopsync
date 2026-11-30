import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractorConfigSchema,
  loopsyncConfigSchema,
  type ExtractorConfig,
} from "../src/adapters/detector.js";
import { extractFailures } from "../src/verify/extractor.js";
import { runTier1Check } from "../src/verify/tier1.js";
import { makeTempDir, removeTempDir } from "./helpers.js";

const node = process.execPath;
const ENV = { LOOPSYNC_EXTRACTOR_API_KEY: "extract-key" };

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: {
    model: string;
    temperature: number;
    response_format: { type: string };
    messages: Array<{ role: string; content: string }>;
  };
}

type ExtractorReply = Record<string, unknown> | string;

function makeFetch(handler: (body: CapturedRequest["body"]) => ExtractorReply) {
  const requests: CapturedRequest[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest["body"];
    requests.push({ url: String(url), init: init ?? {}, body });
    const reply = handler(body);
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, requests };
}

function makeConfig(overrides: Partial<ExtractorConfig> = {}): ExtractorConfig {
  return extractorConfigSchema.parse({
    enabled: true,
    baseUrl: "https://extractor.test/v1",
    model: "extractor-small",
    ...overrides,
  });
}

const LONG_RAW = [
  "HEAD line",
  "x".repeat(70_000),
  "FAIL src/a.test.ts > adds numbers: expected 1 got 2",
  "TAIL line",
].join("\n");

const EXTRACTED_REPLY = {
  failures: [
    {
      file: "src/a.test.ts",
      line: 12,
      testName: "adds numbers",
      errorMessage: "expected 1 got 2",
    },
  ],
};

describe("extractor config", () => {
  it("is fully defaulted and accepts older configs", () => {
    const config = extractorConfigSchema.parse({});
    expect(config).toMatchObject({
      enabled: false,
      apiKeyEnv: "LOOPSYNC_EXTRACTOR_API_KEY",
      timeoutMs: 8000,
    });
    const full = loopsyncConfigSchema.parse({ version: 1 });
    expect(full.verification.extractor.enabled).toBe(false);
    expect(full.harness.toolPruning.enabled).toBe(false);
  });
});

describe("extractFailures", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("loopsync-extract-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  it("passes short logs through unchanged without calling the extractor", async () => {
    const fetchMock = vi.fn();
    const raw = "short failure: expected 1 got 2";
    const result = await extractFailures({
      raw,
      fullLogPath: join(dir, "short.log"),
      maxChars: 4000,
      config: makeConfig(),
      fetch: fetchMock as unknown as typeof fetch,
      env: ENV,
    });

    expect(result).toEqual({ mode: "truncated", excerpt: raw, truncated: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("extracts failures from a long log as compact JSON within maxChars", async () => {
    const { fn, requests } = makeFetch(() => EXTRACTED_REPLY);
    const fullLogPath = join(dir, "logs", "long.log");
    const result = await extractFailures({
      raw: LONG_RAW,
      fullLogPath,
      maxChars: 400,
      config: makeConfig(),
      fetch: fn,
      env: ENV,
    });

    expect(result.mode).toBe("extracted");
    expect(result.truncated).toBe(true);
    expect(result.failures).toEqual(EXTRACTED_REPLY.failures);
    expect(result.excerpt.length).toBeLessThanOrEqual(400);
    expect(result.excerpt).toContain("EXTRACTED 1 failures");
    expect(result.excerpt).toContain(`full log saved to ${fullLogPath}`);
    expect(result.excerpt).toContain('"errorMessage":"expected 1 got 2"');

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://extractor.test/v1/chat/completions");
    expect(requests[0]!.body.model).toBe("extractor-small");
    expect(requests[0]!.body.temperature).toBe(0);
    expect(requests[0]!.body.response_format).toEqual({ type: "json_object" });

    const userMessage = requests[0]!.body.messages.find((message) => message.role === "user");
    const payload = JSON.parse(userMessage!.content) as { log: string };
    expect(payload.log.startsWith("HEAD line")).toBe(true);
    expect(payload.log.endsWith("TAIL line")).toBe(true);
    expect(payload.log.length).toBeLessThan(LONG_RAW.length);
    expect(payload.log).toContain("chars omitted from extractor request");
  });

  it("falls back to loud truncation when the response is not valid JSON", async () => {
    const { fn } = makeFetch(() => "this is not json");
    const result = await extractFailures({
      raw: LONG_RAW,
      fullLogPath: join(dir, "bad.log"),
      maxChars: 400,
      config: makeConfig(),
      fetch: fn,
      env: ENV,
    });

    expect(result.mode).toBe("truncated");
    expect(result.truncated).toBe(true);
    expect(result.excerpt).toContain("[... TRUNCATED");
    expect(result.excerpt).toContain("full log saved to");
    expect(result.excerpt.startsWith("HEAD line")).toBe(true);
    expect(result.excerpt.endsWith("TAIL line")).toBe(true);
  });

  it("falls back when the extractor times out", async () => {
    const neverFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const result = await extractFailures({
      raw: LONG_RAW,
      fullLogPath: join(dir, "timeout.log"),
      maxChars: 400,
      config: makeConfig({ timeoutMs: 25 }),
      fetch: neverFetch,
      env: ENV,
    });

    expect(result.mode).toBe("truncated");
    expect(result.excerpt).toContain("[... TRUNCATED");
  });

  it("falls back without a request when the API key is missing", async () => {
    const fetchMock = vi.fn();
    const result = await extractFailures({
      raw: LONG_RAW,
      fullLogPath: join(dir, "no-key.log"),
      maxChars: 400,
      config: makeConfig({ apiKeyEnv: "LOOPSYNC_EXTRACTOR_TEST_MISSING_KEY" }),
      fetch: fetchMock as unknown as typeof fetch,
      env: {},
    });

    expect(result.mode).toBe("truncated");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("redacts secrets before sending the log to the extractor", async () => {
    const token = "ghp_aaaaaaaaaaaaaaaaaaaaaaaa";
    const raw = `${LONG_RAW}\ntoken=${token}\n`;
    const { fn, requests } = makeFetch(() => EXTRACTED_REPLY);
    await extractFailures({
      raw,
      fullLogPath: join(dir, "secret.log"),
      maxChars: 400,
      config: makeConfig(),
      fetch: fn,
      env: ENV,
    });

    const userMessage = requests[0]!.body.messages.find((message) => message.role === "user");
    expect(userMessage!.content).not.toContain(token);
    expect(userMessage!.content).toContain("[REDACTED:github-token]");
  });

  it("tier1 integration keeps the full log on disk and uses the extracted excerpt", async () => {
    const config = loopsyncConfigSchema.parse({
      verification: {
        extractor: {
          enabled: true,
          baseUrl: "https://extractor.test/v1",
          model: "extractor-small",
        },
      },
    });
    const { fn } = makeFetch(() => EXTRACTED_REPLY);
    const command = `${node} -e 'process.stdout.write("HEAD\\n" + "m".repeat(10000) + "\\nFAIL boom\\nTAIL"); process.exit(1)'`;

    const result = await runTier1Check(
      { id: "fails", cmd: command, timeoutSec: 30, required: true },
      dir,
      join(dir, "logs"),
      400,
      { config, fetch: fn, env: ENV }
    );

    expect(result.passed).toBe(false);
    expect(result.excerpt).toContain("EXTRACTED 1 failures");
    expect(result.excerpt).toContain("expected 1 got 2");
    expect(result.excerpt.length).toBeLessThanOrEqual(400);

    const fullLog = await readFile(result.fullLogPath, "utf8");
    expect(fullLog).toContain("m".repeat(10000));
    expect(fullLog).toContain("FAIL boom");
    expect(fullLog.endsWith("TAIL")).toBe(true);
  });
});
