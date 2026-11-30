import { z } from "zod";

const chatCompletionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
      })
    )
    .min(1),
});

export interface ChatCompletionRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  messages: Array<{ role: "system" | "user"; content: string }>;
  fetchFn: typeof fetch;
  /** Message used when the deadline wins; defaults to a generic timeout error. */
  timeoutMessage?: string;
}

/**
 * One request to an OpenAI-compatible `/chat/completions` endpoint, with an
 * AbortController deadline. Returns the raw assistant content so callers can
 * validate their own JSON shape.
 */
export async function requestChatCompletionContent(
  request: ChatCompletionRequest
): Promise<string> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(request.timeoutMessage ?? `request timed out after ${request.timeoutMs}ms`));
      controller.abort();
    }, request.timeoutMs);
  });

  try {
    const response = await Promise.race([
      request.fetchFn(`${request.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${request.apiKey}`,
        },
        body: JSON.stringify({
          model: request.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: request.messages,
        }),
        signal: controller.signal,
      }),
      timeout,
    ]);

    if (!response.ok) {
      throw new Error(`chat completions endpoint returned HTTP ${response.status}`);
    }
    const payload: unknown = await Promise.race([response.json(), timeout]);
    const completion = chatCompletionSchema.safeParse(payload);
    if (!completion.success) {
      throw new Error("chat completions response is missing choices[0].message.content");
    }
    return completion.data.choices[0]!.message.content;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
