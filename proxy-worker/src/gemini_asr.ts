/**
 * Gemini Transcribe 1 (`gemini-transcribe-1`) 语音识别与云端字幕转录适配模块。
 *
 * 能力覆盖：
 * 1. 短音频同步转录（< 10MB）：供跟读云端识别与复述音频评估复用；
 * 2. 长音频流式上传至 Gemini Files API + `background: true` 后台词级时间戳转录：
 *    无需额外 R2/KV 存储即可完整对接 Echo Loop `/api/v2/user-audio/*` 协议；
 * 3. `WordInfo` 词级时间戳解析与自动分句/短句合并，输出精确对齐客户端的
 *    `{ sentences, words, fullText }`。
 */

const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";
const GEMINI_API_REVISION = "2026-05-20";
const MAX_INLINE_AUDIO_BYTES = 10 * 1024 * 1024;
const UPLOAD_URL_TTL_SECONDS = 15 * 60;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface GeminiAsrConfig {
  apiKey: string;
  model: string;
}

export class GeminiAsrConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiAsrConfigError";
  }
}

export class GeminiAsrUpstreamError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GeminiAsrUpstreamError";
    this.status = status;
  }
}

export interface WordTimestampItem {
  word: string;
  startTime: number;
  endTime: number;
}

export interface TranscriptSentenceItem {
  text: string;
  startTime: number;
  endTime: number;
  startWordIndex: number;
  endWordIndex: number;
}

export interface TranscriptResultPayload {
  sentences: TranscriptSentenceItem[];
  words: WordTimestampItem[];
  fullText: string;
}

export interface GeminiInteractionResponse {
  id?: string;
  status?: string;
  error?: { message?: string; code?: string } | string;
  steps?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
      annotations?: Array<{
        type?: string;
        text?: string;
        start_index?: number;
        end_index?: number;
        start_offset?: string;
        end_offset?: string;
      }>;
    }>;
  }>;
}

/**
 * 解析 Gemini ASR 配置：优先使用 `GEMINI_API_KEY`；若 `LLM_BASE_URL` 本身已是
 * Google Gemini 端点则自动回退复用 `LLM_API_KEY`，避免重复配置密钥。
 */
export function resolveGeminiAsrConfig(env: {
  GEMINI_API_KEY?: string;
  GEMINI_TRANSCRIBE_MODEL?: string;
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
}): GeminiAsrConfig {
  const dedicatedKey = (env.GEMINI_API_KEY ?? "").trim();
  const llmBaseUrl = (env.LLM_BASE_URL ?? "").trim().toLowerCase();
  const llmKey = (env.LLM_API_KEY ?? "").trim();
  const canReuseLlmKey = llmBaseUrl.includes("generativelanguage.googleapis.com");
  const apiKey = dedicatedKey || (canReuseLlmKey ? llmKey : "");

  if (!apiKey) {
    throw new GeminiAsrConfigError(
      "GEMINI_API_KEY secret is not configured (required when LLM_BASE_URL is not Gemini)",
    );
  }

  const model = (env.GEMINI_TRANSCRIBE_MODEL ?? "gemini-transcribe-1").trim();
  return { apiKey, model: model || "gemini-transcribe-1" };
}

/**
 * 将客户端上传的 MIME 类型规范化为 `gemini-transcribe-1` 明确支持的音频格式。
 */
export function normalizeGeminiAudioMimeType(rawMime?: string | null): string {
  const normalized = (rawMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/mp4a-latm":
    case "audio/m4a":
      return "audio/m4a";
    case "audio/x-wav":
    case "audio/wave":
    case "audio/wav":
      return "audio/wav";
    case "audio/mp3":
    case "audio/mpeg":
    case "audio/aac":
    case "audio/ogg":
    case "audio/flac":
    case "audio/opus":
    case "audio/webm":
    case "audio/aiff":
      return normalized;
    default:
      return "audio/m4a";
  }
}

/**
 * 将客户端语言参数规范化为可选 BCP-47 列表；未传或 auto 时交由模型自动检测。
 */
export function resolveLanguageCodes(language?: string | null): string[] | undefined {
  const normalized = (language ?? "").trim().toLowerCase();
  if (!normalized || normalized === "auto") return undefined;
  if (normalized === "en") return ["en-US"];
  if (normalized === "zh") return ["zh-CN"];
  return [normalized];
}

/**
 * 由音频 SHA-256 生成符合 Gemini Files API 命名规则（<=40 字符、小写字母数字与短横线）
 * 的确定性文件 ID，使同一份音频 48 小时内可免重传。
 */
export function geminiFileIdFromSha256(sha256: string): string {
  const cleanHex = sha256.toLowerCase().replace(/[^a-f0-9]/g, "").slice(0, 32);
  if (cleanHex.length < 8) {
    throw new Error("Invalid sha256");
  }
  return `el-${cleanHex}`;
}

export function geminiFileUriFromId(fileId: string): string {
  return `${GEMINI_API_ORIGIN}/v1beta/files/${fileId}`;
}

/**
 * 分块转 Base64，避免对数 MB 的音频使用 `String.fromCharCode(...bytes)` 导致栈溢出。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let binary = "";
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]!);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

/**
 * 为客户端 `PUT` 上传链接签发短期 HMAC-SHA256 签名（免带 Bearer 头且防滥用）。
 */
export async function signUploadParams(
  secret: string,
  fileId: string,
  mimeType: string,
  fileSize: number,
  expiresAtSec: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = `${fileId}|${mimeType}|${fileSize}|${expiresAtSec}`;
  const sigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    TEXT_ENCODER.encode(payload),
  );
  return Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyUploadParams(
  secret: string,
  fileId: string,
  mimeType: string,
  fileSize: number,
  expiresAtSec: number,
  providedSig: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !providedSig || !Number.isFinite(expiresAtSec) || expiresAtSec < nowSec) {
    return false;
  }
  const expectedSig = await signUploadParams(
    secret,
    fileId,
    mimeType,
    fileSize,
    expiresAtSec,
  );
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(providedSig)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(expectedSig)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function uploadExpirySeconds(nowSec = Math.floor(Date.now() / 1000)): number {
  return nowSec + UPLOAD_URL_TTL_SECONDS;
}

/**
 * 短音频同步转录（用于跟读评测与音频复述评估）。
 */
export async function transcribeShortAudioInline(params: {
  config: GeminiAsrConfig;
  audioBytes: Uint8Array;
  mimeType: string;
  language?: string;
}): Promise<string> {
  if (params.audioBytes.byteLength === 0) {
    return "";
  }
  if (params.audioBytes.byteLength > MAX_INLINE_AUDIO_BYTES) {
    throw new GeminiAsrUpstreamError(413, "Audio file exceeds inline ASR limit");
  }

  const normalizedMime = normalizeGeminiAudioMimeType(params.mimeType);
  const languageCodes = resolveLanguageCodes(params.language);

  const response = await fetch(`${GEMINI_API_ORIGIN}/v1beta/interactions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": params.config.apiKey,
      "Api-Revision": GEMINI_API_REVISION,
    },
    body: JSON.stringify({
      model: params.config.model,
      store: false,
      input: [
        {
          type: "audio",
          data: bytesToBase64(params.audioBytes),
          mime_type: normalizedMime,
        },
      ],
      generation_config: {
        transcription_config: {
          mode: { type: "verbatim" },
          ...(languageCodes ? { language_codes: languageCodes } : {}),
        },
      },
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new GeminiAsrUpstreamError(
      response.status,
      `Gemini Transcribe returned ${response.status}: ${detail}`,
    );
  }

  const interaction = (await response.json()) as GeminiInteractionResponse;
  return extractInteractionText(interaction).trim();
}

/**
 * 检查 Gemini Files API 上是否已有相同音频（48 小时有效期内可直接复用）。
 */
export async function checkGeminiFileExists(
  config: GeminiAsrConfig,
  fileId: string,
): Promise<{ exists: boolean; uri?: string }> {
  const response = await fetch(`${GEMINI_API_ORIGIN}/v1beta/files/${fileId}`, {
    method: "GET",
    headers: {
      "x-goog-api-key": config.apiKey,
    },
  });

  if (response.status === 404) {
    return { exists: false };
  }
  if (!response.ok) {
    return { exists: false };
  }

  const data = (await response.json()) as { state?: string; uri?: string };
  if (data.state === "ACTIVE" || data.state === "PROCESSING") {
    return {
      exists: true,
      uri: data.uri || geminiFileUriFromId(fileId),
    };
  }
  return { exists: false };
}

/**
 * 将客户端 PUT 音频流直接以 resumable 方式转发至 Gemini Files API，不整包缓存。
 */
export async function streamAudioToGeminiFiles(params: {
  config: GeminiAsrConfig;
  fileId: string;
  mimeType: string;
  contentLength: number;
  body: ReadableStream<Uint8Array>;
}): Promise<{ uri: string; name: string }> {
  const normalizedMime = normalizeGeminiAudioMimeType(params.mimeType);

  const startRes = await fetch(`${GEMINI_API_ORIGIN}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": params.config.apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(params.contentLength),
      "X-Goog-Upload-Header-Content-Type": normalizedMime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      file: {
        name: `files/${params.fileId}`,
        display_name: params.fileId,
      },
    }),
  });

  if (!startRes.ok) {
    const detail = (await startRes.text()).slice(0, 400);
    throw new GeminiAsrUpstreamError(
      startRes.status,
      `Gemini Files upload start failed (${startRes.status}): ${detail}`,
    );
  }

  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new GeminiAsrUpstreamError(502, "Gemini Files upload URL missing");
  }

  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(params.contentLength),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: params.body,
  });

  if (!uploadRes.ok) {
    const detail = (await uploadRes.text()).slice(0, 400);
    throw new GeminiAsrUpstreamError(
      uploadRes.status,
      `Gemini Files upload finalize failed (${uploadRes.status}): ${detail}`,
    );
  }

  const info = (await uploadRes.json()) as {
    file?: { uri?: string; name?: string };
  };
  return {
    uri: info.file?.uri || geminiFileUriFromId(params.fileId),
    name: info.file?.name || `files/${params.fileId}`,
  };
}

/**
 * 提交后台词级时间戳转录任务（`background: true`），立即返回 Gemini Interaction ID 作为 `jobId`。
 */
export async function submitBackgroundTranscription(params: {
  config: GeminiAsrConfig;
  fileUri: string;
  mimeType: string;
  language?: string;
}): Promise<string> {
  const normalizedMime = normalizeGeminiAudioMimeType(params.mimeType);
  const languageCodes = resolveLanguageCodes(params.language);

  const response = await fetch(`${GEMINI_API_ORIGIN}/v1beta/interactions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": params.config.apiKey,
      "Api-Revision": GEMINI_API_REVISION,
    },
    body: JSON.stringify({
      model: params.config.model,
      background: true,
      input: [
        {
          type: "audio",
          uri: params.fileUri,
          mime_type: normalizedMime,
        },
      ],
      generation_config: {
        transcription_config: {
          mode: {
            type: "verbatim",
            timestamp_granularities: ["word"],
          },
          ...(languageCodes ? { language_codes: languageCodes } : {}),
        },
      },
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new GeminiAsrUpstreamError(
      response.status,
      `Gemini Transcribe submit failed (${response.status}): ${detail}`,
    );
  }

  const interaction = (await response.json()) as GeminiInteractionResponse;
  if (!interaction.id) {
    throw new GeminiAsrUpstreamError(502, "Gemini Transcribe returned no interaction id");
  }
  return interaction.id;
}

/**
 * 查询后台转录任务状态或读取最终结果。
 */
export async function getGeminiInteraction(
  config: GeminiAsrConfig,
  interactionId: string,
): Promise<GeminiInteractionResponse> {
  const response = await fetch(
    `${GEMINI_API_ORIGIN}/v1beta/interactions/${encodeURIComponent(interactionId)}`,
    {
      method: "GET",
      headers: {
        "x-goog-api-key": config.apiKey,
        "Api-Revision": GEMINI_API_REVISION,
      },
    },
  );

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new GeminiAsrUpstreamError(
      response.status,
      `Gemini interaction get failed (${response.status}): ${detail}`,
    );
  }

  return (await response.json()) as GeminiInteractionResponse;
}

/**
 * 将 google-duration 字符串（如 `"1.25s"`、`"0.500s"`）解析为秒数。
 */
export function parseGoogleDurationSeconds(raw?: string): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = /^(-?\d+(?:\.\d+)?)s$/i.exec(trimmed);
  if (!match || !match[1]) return null;
  const seconds = Number.parseFloat(match[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function extractInteractionText(interaction: GeminiInteractionResponse): string {
  const chunks: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const block of step.content ?? []) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        chunks.push(block.text);
      }
    }
  }
  return chunks.join(" ");
}

/**
 * 从完成的 Gemini Transcribe 1 Interaction 中提取词级时间戳并切分为 Echo Loop 句子结构。
 *
 * `WordInfo` 的 `start_index`/`end_index` 为 UTF-8 字节偏移，当 `annotation.text` 缺失时
 * 必须对 `block.text` 按 UTF-8 字节切片，避免多字节字符错位。
 */
export function buildTranscriptResultFromInteraction(
  interaction: GeminiInteractionResponse,
  options?: { mergeSentences?: boolean },
): TranscriptResultPayload {
  const words: WordTimestampItem[] = [];
  const textParts: string[] = [];

  for (const step of interaction.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const block of step.content ?? []) {
      if (block.type !== "text") continue;
      const blockText = typeof block.text === "string" ? block.text : "";
      if (blockText.trim().length > 0) {
        textParts.push(blockText.trim());
      }
      const utf8Bytes = blockText ? TEXT_ENCODER.encode(blockText) : null;

      for (const ann of block.annotations ?? []) {
        const startSec = parseGoogleDurationSeconds(ann.start_offset);
        const endSec = parseGoogleDurationSeconds(ann.end_offset);
        if (startSec === null || endSec === null) continue;

        let token = typeof ann.text === "string" ? ann.text.trim() : "";
        if (
          !token &&
          utf8Bytes &&
          typeof ann.start_index === "number" &&
          typeof ann.end_index === "number" &&
          ann.start_index >= 0 &&
          ann.end_index > ann.start_index &&
          ann.end_index <= utf8Bytes.length
        ) {
          token = TEXT_DECODER.decode(
            utf8Bytes.subarray(ann.start_index, ann.end_index),
          ).trim();
        }
        if (!token) continue;

        words.push({
          word: token,
          startTime: startSec,
          endTime: Math.max(startSec, endSec),
        });
      }
    }
  }

  const fullText =
    textParts.join(" ").trim() || words.map((w) => w.word).join(" ").trim();

  if (words.length === 0) {
    return {
      sentences: fullText
        ? [
            {
              text: fullText,
              startTime: 0,
              endTime: 1,
              startWordIndex: 0,
              endWordIndex: 0,
            },
          ]
        : [],
      words: [],
      fullText,
    };
  }

  const rawSentences = segmentWordsIntoSentences(words);
  const sentences = options?.mergeSentences
    ? mergeShortSentences(rawSentences, words)
    : rawSentences;

  return { sentences, words, fullText };
}

/**
 * 按句末标点（`. ! ?`）、长停顿（>= 1.2s）及单句上限将词列表切分为自然句子。
 */
export function segmentWordsIntoSentences(
  words: WordTimestampItem[],
): TranscriptSentenceItem[] {
  if (words.length === 0) return [];

  const sentences: TranscriptSentenceItem[] = [];
  let startIdx = 0;

  for (let i = 0; i < words.length; i += 1) {
    const cur = words[i]!;
    const next = words[i + 1];
    const isLast = i === words.length - 1;
    const endsWithPunctuation = /[.!?。！？]["')\]”’]*$/.test(cur.word);
    const hasLongPause = next ? next.startTime - cur.endTime >= 1.2 : false;
    const wordCount = i - startIdx + 1;
    const duration = cur.endTime - words[startIdx]!.startTime;
    const hitMaxLength = wordCount >= 28 || duration >= 12;

    if (isLast || endsWithPunctuation || hasLongPause || hitMaxLength) {
      sentences.push(buildSentenceSlice(words, startIdx, i));
      startIdx = i + 1;
    }
  }

  return sentences;
}

/**
 * 合并过短相邻句（目标 3-7 秒，与客户端「合并短句」开关语义一致）。
 */
function mergeShortSentences(
  sentences: TranscriptSentenceItem[],
  words: WordTimestampItem[],
): TranscriptSentenceItem[] {
  if (sentences.length <= 1) return sentences;

  const merged: TranscriptSentenceItem[] = [];
  let acc = sentences[0]!;

  for (let i = 1; i < sentences.length; i += 1) {
    const next = sentences[i]!;
    const accDuration = acc.endTime - acc.startTime;
    const combinedDuration = next.endTime - acc.startTime;
    const gap = next.startTime - acc.endTime;

    if (accDuration < 3.0 && combinedDuration <= 7.0 && gap <= 1.0) {
      acc = buildSentenceSlice(words, acc.startWordIndex, next.endWordIndex);
    } else {
      merged.push(acc);
      acc = next;
    }
  }
  merged.push(acc);
  return merged;
}

function buildSentenceSlice(
  words: WordTimestampItem[],
  startIdx: number,
  endIdx: number,
): TranscriptSentenceItem {
  const first = words[startIdx]!;
  const last = words[endIdx]!;
  const text = words
    .slice(startIdx, endIdx + 1)
    .map((w) => w.word)
    .join(" ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();

  return {
    text,
    startTime: first.startTime,
    endTime: Math.max(first.startTime, last.endTime),
    startWordIndex: startIdx,
    endWordIndex: endIdx,
  };
}
