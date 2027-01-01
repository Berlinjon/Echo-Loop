/**
 * Echo Loop 自建中转路由处理器。
 *
 * 职责划分：
 * 1. 权益与个人资料占位接口（`/api/entitlements`、`/api/v1/me/*`）：固定返回 Plus 有效态；
 * 2. 文本类 AI 接口（翻译、句子解析、意群拆分、AI 查词/短语、学习助手、复述文本评估）：
 *    转发至用户自己的 DeepSeek / Gemini OpenAI 兼容端点，并按客户端 NDJSON 协议流式输出；
 * 3. 语音识别与云端字幕转录接口（跟读识别、音频复述评估、`/api/v2/user-audio/*`）：
 *    通过 Gemini Transcribe 1（`gemini-transcribe-1`）与 Gemini Files API 完成；
 * 4. 其他公开免费接口（客户端配置、词典、播客、打卡卡片等）：剥离自建令牌后直接流式透传官方后端。
 */

import { verifyProxyAccessToken } from "./auth";
import {
  buildTranscriptResultFromInteraction,
  checkGeminiFileExists,
  GeminiAsrConfigError,
  GeminiAsrUpstreamError,
  geminiFileIdFromSha256,
  geminiFileUriFromId,
  getGeminiInteraction,
  normalizeGeminiAudioMimeType,
  resolveGeminiAsrConfig,
  signUploadParams,
  streamAudioToGeminiFiles,
  submitBackgroundTranscription,
  transcribeShortAudioInline,
  uploadExpirySeconds,
  verifyUploadParams,
} from "./gemini_asr";
import {
  LlmConfigError,
  LlmUpstreamError,
  requestLlmJson,
  requestLlmStream,
  resolveLlmConfig,
} from "./llm";
import {
  buildStructuredNdjsonResponse,
  ENTITLEMENT_ACTIVE_HEADERS,
  streamOpenAiSseAsNdjson,
} from "./ndjson";
import {
  buildAnalyzeMessages,
  buildEvaluateReviewBasicMessages,
  buildEvaluateReviewDetailedMessages,
  buildLookupPhraseMessages,
  buildLookupWordMessages,
  buildSenseGroupsMessages,
  buildSentenceChatMessages,
  buildTranslateMessages,
} from "./prompts";

/**
 * 运行期环境类型：在 `wrangler types` 生成的 `Env` 基础上补充通过 `wrangler secret put` 注入的密钥。
 */
export type ProxyEnv = Env & {
  LLM_API_KEY?: string;
  GEMINI_API_KEY?: string;
  PROXY_ACCESS_TOKEN?: string;
};

const VALID_BASIC_RATINGS = new Set([
  "keepTrying",
  "fair",
  "good",
  "excellent",
  "perfect",
]);

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function readStringFields(
  request: Request,
): Promise<Record<string, string>> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const out: Record<string, string> = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") {
        out[key] = value;
      }
    }
    return out;
  }

  const json = await readJsonBody(request);
  const out: Record<string, string> = {};
  if (json) {
    for (const [key, value] of Object.entries(json)) {
      if (typeof value === "string") {
        out[key] = value;
      }
    }
  }
  return out;
}

async function readAudioMultipart(request: Request): Promise<{
  audioBytes: Uint8Array;
  mimeType: string;
  fields: Record<string, string>;
} | null> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return null;
  }
  const form = await request.formData();
  const fields: Record<string, string> = {};
  let fileEntry: Blob | null = null;

  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      fields[key] = value;
    } else if (key === "file") {
      fileEntry = value;
    }
  }

  if (!fileEntry) {
    return null;
  }

  const audioBytes = new Uint8Array(await fileEntry.arrayBuffer());
  const mimeType = fileEntry.type || "audio/m4a";
  return { audioBytes, mimeType, fields };
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function handleEntitlements(): Response {
  return jsonResponse(
    {
      isPremium: true,
      entitlementIds: ["Echo Loop Plus", "premium"],
      productId: "byok_yearly",
      expiresAtMs: 4102444800000, // 2100-01-01T00:00:00.000Z
      willRenew: true,
      source: "paddle",
      purchaseType: "subscription",
    },
    200,
    ENTITLEMENT_ACTIVE_HEADERS,
  );
}

function handleAccountUsage(): Response {
  return jsonResponse({
    plan: "plus",
    periods: [
      {
        type: "monthly",
        limit: null,
        used: 0,
        resetAt: "2099-01-01T00:00:00.000Z",
      },
    ],
  });
}

function handleUserProfile(): Response {
  return jsonResponse({
    userId: "self-hosted-user",
    nickname: "Echo Loop BYOK",
    avatarUrl: null,
    updatedAt: new Date().toISOString(),
  });
}

async function handleUserPreferences(request: Request): Promise<Response> {
  if (request.method === "PUT") {
    const incoming = await readJsonBody(request);
    const expected = Number.parseInt(
      request.headers.get("If-Preference-Revision") ?? "0",
      10,
    );
    const nextRevision = Number.isFinite(expected) && expected >= 0 ? expected + 1 : 1;
    return jsonResponse({
      revision: nextRevision,
      preferences: incoming,
    });
  }
  return jsonResponse({
    revision: 0,
    preferences: null,
  });
}

async function handleTranslateStream(
  request: Request,
  env: ProxyEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonBody(request);
  const text = body ? readOptionalString(body, "text") : undefined;
  if (!text) {
    return jsonResponse({ error: "Missing required field: text" }, 400);
  }

  const config = resolveLlmConfig(env);
  const messages = buildTranslateMessages({
    text,
    previousText: body ? readOptionalString(body, "previousText") : undefined,
    nextText: body ? readOptionalString(body, "nextText") : undefined,
    targetLanguage: body ? readOptionalString(body, "targetLanguage") : undefined,
  });

  const upstreamResponse = await requestLlmStream(config, messages, {
    temperature: 0.2,
  });

  let accumulated = "";
  return streamOpenAiSseAsNdjson({
    upstreamResponse,
    ctx,
    onDelta: (delta) => {
      accumulated += delta;
      return {
        ops: [{ p: ["translation"], v: accumulated }],
      };
    },
    onErrorLog: (error) => {
      console.error(
        JSON.stringify({
          message: "translate_stream_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  });
}

async function handleAnalyzeStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const text = body ? readOptionalString(body, "text") : undefined;
  if (!text) {
    return jsonResponse({ error: "Missing required field: text" }, 400);
  }

  const config = resolveLlmConfig(env);
  const messages = buildAnalyzeMessages({
    text,
    targetLanguage: body ? readOptionalString(body, "targetLanguage") : undefined,
  });
  const result = await requestLlmJson(config, messages, { temperature: 0.2 });
  return buildStructuredNdjsonResponse(result);
}

async function handleSenseGroupsStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const text = body ? readOptionalString(body, "text") : undefined;
  if (!text) {
    return jsonResponse({ error: "Missing required field: text" }, 400);
  }

  const config = resolveLlmConfig(env);
  const messages = buildSenseGroupsMessages({ text });
  const result = await requestLlmJson(config, messages, { temperature: 0.1 });
  return buildStructuredNdjsonResponse(result);
}

async function handleLookupWordStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const query = body ? readOptionalString(body, "query") : undefined;
  if (!query) {
    return jsonResponse({ error: "Missing required field: query" }, 400);
  }

  const config = resolveLlmConfig(env);
  const messages = buildLookupWordMessages({
    query,
    targetLanguage: body ? readOptionalString(body, "targetLanguage") : undefined,
  });
  const result = await requestLlmJson(config, messages, { temperature: 0.2 });
  return buildStructuredNdjsonResponse(result);
}

async function handleLookupPhraseStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const query = body ? readOptionalString(body, "query") : undefined;
  if (!query) {
    return jsonResponse({ error: "Missing required field: query" }, 400);
  }
  if (query.length > 200) {
    return jsonResponse({ code: "phrase_too_long", error: "Phrase too long" }, 400);
  }

  const config = resolveLlmConfig(env);
  const messages = buildLookupPhraseMessages({
    query,
    targetLanguage: body ? readOptionalString(body, "targetLanguage") : undefined,
  });
  const result = await requestLlmJson(config, messages, { temperature: 0.2 });
  return buildStructuredNdjsonResponse(result);
}

async function handleChatSentenceStream(
  request: Request,
  env: ProxyEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonBody(request);
  const rawMessages = body?.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return jsonResponse({ error: "Missing required field: messages" }, 400);
  }

  const history: Array<{ role: string; content: string }> = [];
  for (const item of rawMessages) {
    if (item !== null && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const role = record.role;
      const content = record.content;
      if (typeof role === "string" && typeof content === "string") {
        history.push({ role, content });
      }
    }
  }

  const context =
    body?.context !== null &&
    typeof body?.context === "object" &&
    !Array.isArray(body?.context)
      ? (body.context as Record<string, unknown>)
      : undefined;

  const config = resolveLlmConfig(env);
  const messages = buildSentenceChatMessages({
    history,
    context,
    targetLanguage: body ? readOptionalString(body, "targetLanguage") : undefined,
  });

  const upstreamResponse = await requestLlmStream(config, messages, {
    temperature: 0.4,
  });

  return streamOpenAiSseAsNdjson({
    upstreamResponse,
    ctx,
    initialFrames: [{ meta: { messageId: crypto.randomUUID() } }],
    onDelta: (delta) => ({ delta }),
    onErrorLog: (error) => {
      console.error(
        JSON.stringify({
          message: "chat_stream_failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  });
}

async function evaluateBasicFromTranscript(
  env: ProxyEnv,
  transcript: string,
  originalText: string,
): Promise<Response> {
  const config = resolveLlmConfig(env);
  const messages = buildEvaluateReviewBasicMessages({ transcript, originalText });
  const result = await requestLlmJson(config, messages, { temperature: 0.1 });
  const rawRating = typeof result.rating === "string" ? result.rating : "fair";
  const rating = VALID_BASIC_RATINGS.has(rawRating) ? rawRating : "fair";

  return jsonResponse({ text: transcript, rating }, 200, ENTITLEMENT_ACTIVE_HEADERS);
}

async function evaluateDetailedFromTranscript(
  env: ProxyEnv,
  transcript: string,
  originalText: string,
  targetLanguage?: string,
): Promise<Response> {
  const config = resolveLlmConfig(env);
  const messages = buildEvaluateReviewDetailedMessages({
    transcript,
    originalText,
    targetLanguage,
  });
  const result = await requestLlmJson(config, messages, { temperature: 0.2 });
  return buildStructuredNdjsonResponse(result, { meta: { transcript } });
}

async function handleEvaluateReviewBasicTranscript(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const transcript = body ? readOptionalString(body, "transcript") : undefined;
  const originalText = body ? readOptionalString(body, "originalText") : undefined;
  if (!transcript || !originalText) {
    return jsonResponse(
      { error: "Missing required fields: transcript, originalText" },
      400,
    );
  }
  return await evaluateBasicFromTranscript(env, transcript, originalText);
}

async function handleEvaluateReviewTranscriptStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const fields = await readStringFields(request);
  const transcript = fields.transcript?.trim();
  const originalText = fields.originalText?.trim();
  if (!transcript || !originalText) {
    return jsonResponse(
      { error: "Missing required fields: transcript, originalText" },
      400,
    );
  }
  return await evaluateDetailedFromTranscript(
    env,
    transcript,
    originalText,
    fields.targetLanguage,
  );
}

async function handleEvaluateListenRepeat(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const upload = await readAudioMultipart(request);
  if (!upload) {
    return jsonResponse({ error: "Missing required multipart field: file" }, 400);
  }
  const asrConfig = resolveGeminiAsrConfig(env);
  const text = await transcribeShortAudioInline({
    config: asrConfig,
    audioBytes: upload.audioBytes,
    mimeType: upload.mimeType,
    language: upload.fields.language ?? "en",
  });
  if (!text) {
    return jsonResponse({ code: "no_speech", error: "No speech detected" }, 422);
  }
  return jsonResponse({ text }, 200, ENTITLEMENT_ACTIVE_HEADERS);
}

async function handleEvaluateReviewBasicAudio(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const upload = await readAudioMultipart(request);
  const originalText = upload?.fields.originalText?.trim();
  if (!upload || !originalText) {
    return jsonResponse(
      { error: "Missing required multipart fields: file, originalText" },
      400,
    );
  }
  const asrConfig = resolveGeminiAsrConfig(env);
  const transcript = await transcribeShortAudioInline({
    config: asrConfig,
    audioBytes: upload.audioBytes,
    mimeType: upload.mimeType,
    language: upload.fields.language ?? "en",
  });
  if (!transcript) {
    return jsonResponse({ code: "no_speech", error: "No speech detected" }, 422);
  }
  return await evaluateBasicFromTranscript(env, transcript, originalText);
}

async function handleEvaluateReviewAudioStream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const upload = await readAudioMultipart(request);
  const originalText = upload?.fields.originalText?.trim();
  if (!upload || !originalText) {
    return jsonResponse(
      { error: "Missing required multipart fields: file, originalText" },
      400,
    );
  }
  const asrConfig = resolveGeminiAsrConfig(env);
  const transcript = await transcribeShortAudioInline({
    config: asrConfig,
    audioBytes: upload.audioBytes,
    mimeType: upload.mimeType,
    language: upload.fields.language ?? "en",
  });
  if (!transcript) {
    return jsonResponse({ code: "no_speech", error: "No speech detected" }, 422);
  }
  return await evaluateDetailedFromTranscript(
    env,
    transcript,
    originalText,
    upload.fields.targetLanguage,
  );
}

async function handleTranscriptionUploadUrl(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const sha256 = body ? readOptionalString(body, "sha256") : undefined;
  const rawMime = body ? readOptionalString(body, "mimeType") : undefined;
  const fileSize = typeof body?.fileSize === "number" ? body.fileSize : 0;

  if (!sha256 || !rawMime || !Number.isFinite(fileSize) || fileSize <= 0) {
    return jsonResponse(
      { code: "missing_fields", error: "Missing required fields: sha256, mimeType, fileSize" },
      400,
    );
  }

  let fileId: string;
  try {
    fileId = geminiFileIdFromSha256(sha256);
  } catch {
    return jsonResponse({ error: "Invalid sha256" }, 400);
  }

  const asrConfig = resolveGeminiAsrConfig(env);
  const existing = await checkGeminiFileExists(asrConfig, fileId);
  if (existing.exists) {
    return jsonResponse(
      {
        audioExists: true,
        uploadUrl: null,
        objectName: `files/${fileId}`,
        publicUrl: existing.uri ?? geminiFileUriFromId(fileId),
      },
      200,
      ENTITLEMENT_ACTIVE_HEADERS,
    );
  }

  const normalizedMime = normalizeGeminiAudioMimeType(rawMime);
  const exp = uploadExpirySeconds();
  const sig = await signUploadParams(
    env.PROXY_ACCESS_TOKEN ?? "",
    fileId,
    normalizedMime,
    fileSize,
    exp,
  );
  const origin = new URL(request.url).origin;
  const uploadUrl =
    `${origin}/api/v2/user-audio/upload/${fileId}` +
    `?mime=${encodeURIComponent(normalizedMime)}&size=${fileSize}&exp=${exp}&sig=${sig}`;

  return jsonResponse(
    {
      audioExists: false,
      uploadUrl,
      objectName: `files/${fileId}`,
      publicUrl: geminiFileUriFromId(fileId),
    },
    200,
    ENTITLEMENT_ACTIVE_HEADERS,
  );
}

async function handleTranscriptionUploadPut(
  request: Request,
  env: ProxyEnv,
  fileId: string,
): Promise<Response> {
  const url = new URL(request.url);
  const mime = url.searchParams.get("mime") ?? "";
  const size = Number.parseInt(url.searchParams.get("size") ?? "", 10);
  const exp = Number.parseInt(url.searchParams.get("exp") ?? "", 10);
  const sig = url.searchParams.get("sig") ?? "";

  const valid = await verifyUploadParams(
    env.PROXY_ACCESS_TOKEN ?? "",
    fileId,
    mime,
    size,
    exp,
    sig,
  );
  if (!valid) {
    return jsonResponse({ error: "Invalid or expired upload signature" }, 401);
  }
  if (!request.body) {
    return jsonResponse({ error: "Empty request body" }, 400);
  }

  const contentLengthHeader = Number.parseInt(
    request.headers.get("Content-Length") ?? "",
    10,
  );
  const contentLength =
    Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
      ? contentLengthHeader
      : size;

  const asrConfig = resolveGeminiAsrConfig(env);
  await streamAudioToGeminiFiles({
    config: asrConfig,
    fileId,
    mimeType: mime,
    contentLength,
    body: request.body,
  });

  return new Response(null, { status: 200 });
}

async function handleSubmitTranscription(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const body = await readJsonBody(request);
  const sha256 = body ? readOptionalString(body, "sha256") : undefined;
  const language = body ? readOptionalString(body, "language") : undefined;
  const rawMime = body ? readOptionalString(body, "mimeType") : undefined;
  const publicUrl = body ? readOptionalString(body, "publicUrl") : undefined;

  if (!sha256) {
    return jsonResponse(
      { code: "missing_fields", error: "Missing required field: sha256" },
      400,
    );
  }

  let fileUri = publicUrl;
  if (!fileUri) {
    try {
      fileUri = geminiFileUriFromId(geminiFileIdFromSha256(sha256));
    } catch {
      return jsonResponse({ error: "Invalid sha256" }, 400);
    }
  }

  const asrConfig = resolveGeminiAsrConfig(env);
  const jobId = await submitBackgroundTranscription({
    config: asrConfig,
    fileUri,
    mimeType: rawMime ?? "audio/m4a",
    language,
  });

  return jsonResponse(
    { cached: false, jobId, transcript: null },
    200,
    ENTITLEMENT_ACTIVE_HEADERS,
  );
}

async function handleTranscriptionJobStatus(
  env: ProxyEnv,
  jobId: string,
): Promise<Response> {
  const asrConfig = resolveGeminiAsrConfig(env);
  const interaction = await getGeminiInteraction(asrConfig, jobId);

  switch (interaction.status) {
    case "completed":
      return jsonResponse({ status: "succeeded" }, 200, ENTITLEMENT_ACTIVE_HEADERS);
    case "failed":
    case "cancelled": {
      const errorMessage =
        typeof interaction.error === "string"
          ? interaction.error
          : interaction.error?.message ?? `Interaction ${interaction.status}`;
      return jsonResponse(
        { status: "failed", errorMessage },
        200,
        ENTITLEMENT_ACTIVE_HEADERS,
      );
    }
    case "queued":
      return jsonResponse({ status: "queued" }, 200, ENTITLEMENT_ACTIVE_HEADERS);
    default:
      return jsonResponse({ status: "running" }, 200, ENTITLEMENT_ACTIVE_HEADERS);
  }
}

async function handleGetTranscript(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const jobId = url.searchParams.get("jobId")?.trim();
  if (!jobId) {
    // 上传前预检不带 jobId：返回 404 让客户端继续正常上传并触发后台转录。
    return jsonResponse({ error: "Transcript not cached" }, 404);
  }

  const mergeSentences = url.searchParams.get("mergeSentences") === "true";
  const asrConfig = resolveGeminiAsrConfig(env);
  const interaction = await getGeminiInteraction(asrConfig, jobId);

  if (interaction.status !== "completed") {
    return jsonResponse(
      { error: `Transcription not completed (status=${interaction.status ?? "unknown"})` },
      409,
    );
  }

  const transcript = buildTranscriptResultFromInteraction(interaction, {
    mergeSentences,
  });
  return jsonResponse(
    {
      sentences: transcript.sentences,
      words: transcript.words,
      fullText: transcript.fullText,
    },
    200,
    ENTITLEMENT_ACTIVE_HEADERS,
  );
}

/**
 * 流式透传非 AI 公共接口给官方后端，避免整包缓存并剥离自建代理令牌。
 */
async function proxyToOfficialUpstream(
  request: Request,
  env: ProxyEnv,
): Promise<Response> {
  const upstreamBase = (env.UPSTREAM_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!upstreamBase) {
    return jsonResponse({ error: "UPSTREAM_API_BASE_URL is not configured" }, 500);
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${upstreamBase}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers(request.headers);
  // 剥离自建代理令牌，避免官方公共接口收到未知 Bearer 后返回 401。
  headers.delete("Authorization");
  headers.delete("Host");

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "follow",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  const upstreamResponse = await fetch(targetUrl, init);
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: upstreamResponse.headers,
  });
}

function isProtectedProxyRoute(pathname: string): boolean {
  if (pathname.startsWith("/api/v2/user-audio/upload/")) {
    // PUT 音频上传由客户端裸 Dio 发起，改走短期 HMAC 签名验权。
    return false;
  }
  return (
    pathname === "/api/entitlements" ||
    pathname.startsWith("/api/v1/me/") ||
    pathname.startsWith("/api/v1/stream/") ||
    pathname.startsWith("/api/v1/evaluate-review") ||
    pathname === "/api/v1/evaluate-listen-repeat" ||
    pathname.startsWith("/api/v2/user-audio/")
  );
}

export async function routeRequest(
  request: Request,
  env: ProxyEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/health" && request.method === "GET") {
    return jsonResponse({
      ok: true,
      model: env.LLM_MODEL,
      llmBaseUrl: env.LLM_BASE_URL,
      transcribeModel: env.GEMINI_TRANSCRIBE_MODEL,
    });
  }

  if (isProtectedProxyRoute(pathname)) {
    const authorized = await verifyProxyAccessToken(
      request,
      env.PROXY_ACCESS_TOKEN,
    );
    if (!authorized) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }
  }

  try {
    if (pathname === "/api/entitlements" && request.method === "GET") {
      return handleEntitlements();
    }
    if (pathname === "/api/v1/me/usage" && request.method === "GET") {
      return handleAccountUsage();
    }
    if (
      pathname === "/api/v1/me/profile" &&
      (request.method === "GET" || request.method === "PATCH")
    ) {
      return handleUserProfile();
    }
    if (
      pathname === "/api/v1/me/preferences" &&
      (request.method === "GET" || request.method === "PUT")
    ) {
      return await handleUserPreferences(request);
    }
    if (pathname === "/api/v1/me/onboarding" && request.method === "PUT") {
      return new Response(null, { status: 204 });
    }

    if (
      request.method === "PUT" &&
      pathname.startsWith("/api/v2/user-audio/upload/")
    ) {
      const fileId = decodeURIComponent(
        pathname.slice("/api/v2/user-audio/upload/".length),
      );
      return await handleTranscriptionUploadPut(request, env, fileId);
    }

    if (
      request.method === "GET" &&
      pathname.startsWith("/api/v2/user-audio/job-status/")
    ) {
      const jobId = decodeURIComponent(
        pathname.slice("/api/v2/user-audio/job-status/".length),
      );
      return await handleTranscriptionJobStatus(env, jobId);
    }

    if (request.method === "GET" && pathname === "/api/v2/user-audio/transcript") {
      return await handleGetTranscript(request, env);
    }

    if (request.method === "POST") {
      switch (pathname) {
        case "/api/v1/stream/translate":
          return await handleTranslateStream(request, env, ctx);
        case "/api/v1/stream/analyze":
          return await handleAnalyzeStream(request, env);
        case "/api/v1/stream/sense-groups":
          return await handleSenseGroupsStream(request, env);
        case "/api/v1/stream/lookup-word":
          return await handleLookupWordStream(request, env);
        case "/api/v1/stream/lookup-phrase":
          return await handleLookupPhraseStream(request, env);
        case "/api/v1/stream/chat/sentence":
          return await handleChatSentenceStream(request, env, ctx);
        case "/api/v1/evaluate-listen-repeat":
          return await handleEvaluateListenRepeat(request, env);
        case "/api/v1/evaluate-review-basic-transcript":
          return await handleEvaluateReviewBasicTranscript(request, env);
        case "/api/v1/stream/evaluate-review-transcript":
          return await handleEvaluateReviewTranscriptStream(request, env);
        case "/api/v1/evaluate-review-basic":
          return await handleEvaluateReviewBasicAudio(request, env);
        case "/api/v1/stream/evaluate-review":
          return await handleEvaluateReviewAudioStream(request, env);
        case "/api/v2/user-audio/upload-url":
          return await handleTranscriptionUploadUrl(request, env);
        case "/api/v2/user-audio/submit-transcription":
          return await handleSubmitTranscription(request, env);
      }
    }

    return await proxyToOfficialUpstream(request, env);
  } catch (error) {
    if (error instanceof LlmConfigError || error instanceof GeminiAsrConfigError) {
      console.error(
        JSON.stringify({
          message: "proxy_config_error",
          path: pathname,
          error: error.message,
        }),
      );
      return jsonResponse({ error: error.message }, 500);
    }
    if (error instanceof LlmUpstreamError || error instanceof GeminiAsrUpstreamError) {
      console.error(
        JSON.stringify({
          message: "upstream_ai_error",
          path: pathname,
          status: error.status,
          error: error.message,
        }),
      );
      const clientStatus = error.status === 413 ? 413 : 502;
      return jsonResponse({ error: error.message }, clientStatus);
    }

    console.error(
      JSON.stringify({
        message: "unhandled_proxy_error",
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return jsonResponse({ error: "Internal server error" }, 500);
  }
}
