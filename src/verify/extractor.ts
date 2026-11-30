import { z } from "zod";
import type { ExtractorConfig } from "../adapters/detector.js";
import { redactSecrets } from "../guards/circuit-breaker.js";
import { requestChatCompletionContent } from "./chat-completion.js";
import { truncateLoudly } from "./tier1.js";

export const extractedFailureSchema = z.object({
  file: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  testName: z.string().min(1).optional(),
  errorMessage: z.string().min(1),
});

export type ExtractedFailure = z.infer<typeof extractedFailureSchema>;

const extractionResponseSchema = z.object({
  failures: z.array(extractedFailureSchema),
});

/** Cap the log payload sent to the extractor: 20% head and 80% tail of ~60k chars. */
const MAX_REQUEST_CHARS = 60_000;

const EXTRACTOR_SYSTEM_PROMPT = [
  "You extract failures from the output of a failing command, test run, or CI job.",
  "Use only failures that are visible in the supplied log.",
  'Reply with JSON only, no markdown: {"failures":[{"file"?: string, "line"?: number, "testName"?: string, "errorMessage": string}]}.',
  "Each errorMessage must be short and self-contained.",
  'If the log shows no clear failure, reply with {"failures":[]}.',
].join("\n");

export interface ExtractFailuresParams {
  raw: string;
  fullLogPath: string;
  maxChars: number;
  config: ExtractorConfig;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface ExtractFailuresResult {
  mode: "extracted" | "truncated";
  excerpt: string;
  truncated: boolean;
  failures?: ExtractedFailure[];
}

function capRequestPayload(text: string): string {
  if (text.length <= MAX_REQUEST_CHARS) {
    return text;
  }
  const headSize = Math.floor(MAX_REQUEST_CHARS * 0.2);
  const tailSize = MAX_REQUEST_CHARS - headSize;
  const omitted = text.length - MAX_REQUEST_CHARS;
  return [
    text.slice(0, headSize),
    `\n\n[... ${omitted} chars omitted from extractor request ...]\n\n`,
    text.slice(text.length - tailSize),
  ].join("");
}

function fallback(raw: string, fullLogPath: string, maxChars: number): ExtractFailuresResult {
  const { truncated, excerpt } = truncateLoudly(raw, fullLogPath, maxChars);
  return { mode: "truncated", excerpt, truncated };
}

function redactFailure(failure: ExtractedFailure): ExtractedFailure {
  return {
    ...(failure.file ? { file: redactSecrets(failure.file) } : {}),
    ...(failure.line !== undefined ? { line: failure.line } : {}),
    ...(failure.testName ? { testName: redactSecrets(failure.testName) } : {}),
    errorMessage: redactSecrets(failure.errorMessage),
  };
}

/**
 * Replace loud truncation with a compact extracted failure list when a log is
 * long and an extractor is configured. The full raw log is written by the caller
 * and is never replaced by the excerpt. Every failure path falls back to
 * `truncateLoudly` output, so the excerpt is never worse than truncation.
 */
export async function extractFailures(
  params: ExtractFailuresParams
): Promise<ExtractFailuresResult> {
  const { raw, fullLogPath, maxChars, config } = params;
  if (raw.length <= maxChars || !config.enabled) {
    return fallback(raw, fullLogPath, maxChars);
  }

  const apiKey = (params.env ?? process.env)[config.apiKeyEnv]?.trim();
  if (!config.baseUrl || !config.model || !apiKey) {
    return fallback(raw, fullLogPath, maxChars);
  }

  const redacted = redactSecrets(raw);
  try {
    const content = await requestChatCompletionContent({
      baseUrl: config.baseUrl,
      apiKey,
      model: config.model,
      timeoutMs: config.timeoutMs,
      fetchFn: params.fetch ?? fetch,
      timeoutMessage: `extractor request timed out after ${config.timeoutMs}ms`,
      messages: [
        { role: "system", content: EXTRACTOR_SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify({ log: capRequestPayload(redacted) }) },
      ],
    });

    let parsedContent: unknown;
    try {
      parsedContent = JSON.parse(content);
    } catch {
      return fallback(raw, fullLogPath, maxChars);
    }

    const parsed = extractionResponseSchema.safeParse(parsedContent);
    if (!parsed.success || parsed.data.failures.length === 0) {
      return fallback(raw, fullLogPath, maxChars);
    }

    const failures = parsed.data.failures.map(redactFailure);
    const build = (rendered: ExtractedFailure[]): string =>
      [
        `[... EXTRACTED ${rendered.length} failures ... full log saved to ${fullLogPath} ...]`,
        JSON.stringify({ failures: rendered }),
      ].join("\n");

    let rendered = failures;
    let excerpt = build(rendered);
    while (excerpt.length > maxChars && rendered.length > 0) {
      rendered = rendered.slice(0, -1);
      excerpt = build(rendered);
    }
    if (rendered.length === 0) {
      return fallback(raw, fullLogPath, maxChars);
    }

    return { mode: "extracted", excerpt, truncated: true, failures: rendered };
  } catch {
    return fallback(raw, fullLogPath, maxChars);
  }
}
