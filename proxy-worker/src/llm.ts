/**
 * OpenAI 兼容 LLM 客户端（同时支持 DeepSeek 与 Gemini OpenAI 兼容端点）。
 *
 * - DeepSeek: `LLM_BASE_URL=https://api.deepseek.com/v1`, `LLM_MODEL=deepseek-flash`
 * - Gemini:   `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=gemini-3.1-flash-lite`
 */

export interface ChatCompletionMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmConfigError";
  }
}

export class LlmUpstreamError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "LlmUpstreamError";
    this.status = status;
  }
}

export function resolveLlmConfig(env: {
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
}): LlmConfig {
  const baseUrl = (env.LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const apiKey = (env.LLM_API_KEY ?? "").trim();
  const model = (env.LLM_MODEL ?? "").trim();

  if (!baseUrl) {
    throw new LlmConfigError("LLM_BASE_URL is not configured");
  }
  if (!apiKey) {
    throw new LlmConfigError("LLM_API_KEY secret is not configured");
  }
  if (!model) {
    throw new LlmConfigError("LLM_MODEL is not configured");
  }

  return { baseUrl, apiKey, model };
}

/**
 * 发起流式 chat/completions 请求，返回上游原始 Response 供直接管道转换。
 */
export async function requestLlmStream(
  config: LlmConfig,
  messages: ChatCompletionMessage[],
  options?: { temperature?: number },
): Promise<Response> {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      stream: true,
      temperature: options?.temperature ?? 0.3,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new LlmUpstreamError(
      response.status,
      `LLM upstream returned ${response.status}: ${detail}`,
    );
  }

  return response;
}

interface ChatCompletionJsonResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

/**
 * 发起结构化 JSON 输出请求，返回解析后的 JSON 对象。
 */
export async function requestLlmJson(
  config: LlmConfig,
  messages: ChatCompletionMessage[],
  options?: { temperature?: number },
): Promise<Record<string, unknown>> {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      stream: false,
      temperature: options?.temperature ?? 0.2,
      response_format: { type: "json_object" },
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new LlmUpstreamError(
      response.status,
      `LLM upstream returned ${response.status}: ${detail}`,
    );
  }

  const data = (await response.json()) as ChatCompletionJsonResponse;
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new LlmUpstreamError(502, "LLM returned empty content");
  }

  return parseJsonObjectFromLlmText(content);
}

/**
 * 容错提取模型返回的 JSON 对象（兼容偶尔包裹的 ```json 代码块）。
 */
export function parseJsonObjectFromLlmText(raw: string): Record<string, unknown> {
  let cleaned = raw.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  const parsed: unknown = JSON.parse(cleaned);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("LLM output is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}
