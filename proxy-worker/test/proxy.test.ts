import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

const AUTH_HEADERS = {
  Authorization: "Bearer test-proxy-token",
  "Content-Type": "application/json",
};

function parseNdjson(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createSseResponse(chunks: string[]): Response {
  const payload =
    chunks
      .map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`)
      .join("") + "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("echo-loop-byok-proxy Worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("健康检查返回模型配置", async () => {
    const res = await exports.default.fetch("https://worker.test/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.model).toBe("deepseek-flash");
  });

  it("未携带有效令牌访问受保护路由返回 401", async () => {
    const res = await exports.default.fetch(
      "https://worker.test/api/entitlements",
    );
    expect(res.status).toBe(401);

    const wrong = await exports.default.fetch(
      "https://worker.test/api/entitlements",
      {
        headers: { Authorization: "Bearer wrong-token" },
      },
    );
    expect(wrong.status).toBe(401);
  });

  it("权益与用量接口返回有效 Plus 态", async () => {
    const entRes = await exports.default.fetch(
      "https://worker.test/api/entitlements",
      { headers: AUTH_HEADERS },
    );
    expect(entRes.status).toBe(200);
    expect(entRes.headers.get("x-entitlement-active")).toBe("1");
    const entBody = (await entRes.json()) as Record<string, unknown>;
    expect(entBody.isPremium).toBe(true);

    const usageRes = await exports.default.fetch(
      "https://worker.test/api/v1/me/usage",
      { headers: AUTH_HEADERS },
    );
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as Record<string, unknown>;
    expect(usageBody.plan).toBe("plus");
  });

  it("翻译接口将 OpenAI SSE 实时转为 Echo Loop ops NDJSON 流", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => createSseResponse(["你好", "，世界"]));

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/stream/translate",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ text: "Hello, world", targetLanguage: "zh-CN" }),
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-entitlement-active")).toBe("1");
    const frames = parseNdjson(await res.text());
    expect(frames).toEqual([
      { ops: [{ p: ["translation"], v: "你好" }] },
      { ops: [{ p: ["translation"], v: "你好，世界" }] },
      { done: true },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://mock-llm.test/v1/chat/completions",
    );
  });

  it("句子解析接口返回符合客户端结构的 ops 帧与 done 帧", async () => {
    const analysis = {
      grammar: [{ point: "主系表结构", note: "简单陈述句。" }],
      vocabulary: [{ term: "world", note: "世界" }],
      listening: [{ phrase: "Hello world", note: "注意重音。" }],
    };

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(analysis) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/stream/analyze",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ text: "Hello world", targetLanguage: "zh-CN" }),
      },
    );

    expect(res.status).toBe(200);
    const frames = parseNdjson(await res.text());
    expect(frames.at(-1)).toEqual({ done: true });
    expect(frames[0]).toEqual({
      ops: [
        { p: ["grammar", 0, "point"], v: "主系表结构" },
        { p: ["grammar", 0, "note"], v: "简单陈述句。" },
      ],
    });
  });

  it("学习助手接口将 SSE 转为 meta + delta + done 文本流", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () =>
      createSseResponse(["这是", "解析。"]),
    );

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/stream/chat/sentence",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          messages: [{ role: "user", content: "这句话什么意思？" }],
          context: { sentence: "Take it easy." },
          targetLanguage: "zh-CN",
        }),
      },
    );

    expect(res.status).toBe(200);
    const frames = parseNdjson(await res.text());
    expect(frames[0]).toHaveProperty("meta.messageId");
    expect(frames.slice(1)).toEqual([
      { delta: "这是" },
      { delta: "解析。" },
      { done: true },
    ]);
  });

  it("公共接口剥离自建令牌后透传给官方后端", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/client/config?platform=android",
      {
        headers: { Authorization: "Bearer test-proxy-token" },
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://mock-upstream.test/api/v1/client/config?platform=android",
    );
    const forwardedHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(forwardedHeaders.has("Authorization")).toBe(false);
  });

  it("意群拆分与查词接口支持剥离 markdown 代码块并输出 ops 帧", async () => {
    const fencedJson = '```json\n{"medium":["Hello world"],"fine":["Hello","world"]}\n```';
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: fencedJson } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/stream/sense-groups",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ text: "Hello world" }),
      },
    );
    expect(res.status).toBe(200);
    const frames = parseNdjson(await res.text());
    expect(frames).toEqual([
      { ops: [{ p: ["medium", 0], v: "Hello world" }] },
      {
        ops: [
          { p: ["fine", 0], v: "Hello" },
          { p: ["fine", 1], v: "world" },
        ],
      },
      { done: true },
    ]);

    const tooLong = await exports.default.fetch(
      "https://worker.test/api/v1/stream/lookup-phrase",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ query: "a".repeat(201) }),
      },
    );
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ code: "phrase_too_long" });
  });

  it("复述文本评估接口返回基础评级与流式详细报告", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ rating: "excellent" }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const basicRes = await exports.default.fetch(
      "https://worker.test/api/v1/evaluate-review-basic-transcript",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          transcript: "He went to school early.",
          originalText: "He arrived at school early in the morning.",
        }),
      },
    );
    expect(basicRes.status).toBe(200);
    expect(await basicRes.json()).toEqual({
      text: "He went to school early.",
      rating: "excellent",
    });

    const detailed = {
      keyPoints: [
        {
          keyPoint: "按时到校",
          original: "arrived at school early",
          transcript: "went to school early",
          status: "covered",
          feedback: "表达清晰",
        },
      ],
      corrections: [],
      summary: "整体复述准确。",
      suggestion: "可补充时间状语。",
      rating: "good",
    };

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(detailed) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const form = new FormData();
    form.set("transcript", "He went to school early.");
    form.set("originalText", "He arrived at school early in the morning.");
    form.set("targetLanguage", "zh-CN");

    const streamRes = await exports.default.fetch(
      "https://worker.test/api/v1/stream/evaluate-review-transcript",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-proxy-token" },
        body: form,
      },
    );
    expect(streamRes.status).toBe(200);
    const frames = parseNdjson(await streamRes.text());
    expect(frames[0]).toEqual({
      meta: { transcript: "He went to school early." },
    });
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it("跟读云端识别接口通过 Gemini Transcribe 1 返回文本并在空白语音时返回 422", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              id: "v1_short_1",
              status: "completed",
              steps: [
                {
                  type: "model_output",
                  content: [{ type: "text", text: "Practice makes perfect." }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      )
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              id: "v1_short_2",
              status: "completed",
              steps: [
                {
                  type: "model_output",
                  content: [{ type: "text", text: "   " }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );

    const form1 = new FormData();
    form1.set("file", new File([new Uint8Array([1, 2, 3, 4])], "clip.m4a", { type: "audio/mp4" }));
    form1.set("language", "en");

    const okRes = await exports.default.fetch(
      "https://worker.test/api/v1/evaluate-listen-repeat",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-proxy-token" },
        body: form1,
      },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ text: "Practice makes perfect." });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    );

    const form2 = new FormData();
    form2.set("file", new File([new Uint8Array([1, 2])], "silent.m4a", { type: "audio/mp4" }));
    const emptyRes = await exports.default.fetch(
      "https://worker.test/api/v1/evaluate-listen-repeat",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-proxy-token" },
        body: form2,
      },
    );
    expect(emptyRes.status).toBe(422);
    expect(await emptyRes.json()).toMatchObject({ code: "no_speech" });
  });

  it("音频复述接口串联 Gemini Transcribe 1 转录与 LLM 详细评估", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              id: "v1_retell_asr",
              status: "completed",
              steps: [
                {
                  type: "model_output",
                  content: [{ type: "text", text: "She finished her project on time." }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      )
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      keyPoints: [
                        {
                          keyPoint: "按时完成项目",
                          original: "completed the project on schedule",
                          transcript: "finished her project on time",
                          status: "covered",
                          feedback: "意思完整",
                        },
                      ],
                      corrections: [],
                      summary: "复述很准确。",
                      suggestion: "继续保持。",
                      rating: "excellent",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );

    const form = new FormData();
    form.set("file", new File([new Uint8Array([9, 8, 7])], "retell.m4a", { type: "audio/m4a" }));
    form.set("originalText", "She completed the project on schedule.");
    form.set("targetLanguage", "zh-CN");

    const res = await exports.default.fetch(
      "https://worker.test/api/v1/stream/evaluate-review",
      {
        method: "POST",
        headers: { Authorization: "Bearer test-proxy-token" },
        body: form,
      },
    );
    expect(res.status).toBe(200);
    const frames = parseNdjson(await res.text());
    expect(frames[0]).toEqual({
      meta: { transcript: "She finished her project on time." },
    });
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it("云端字幕转录全链路：预检 404 → 签名流式上传 → 后台提交 → 轮询状态 → 输出词级与句级字幕", async () => {
    const sha256 = "a".repeat(64);
    const fileId = `el-${"a".repeat(32)}`;
    const expectedFileUri = `https://generativelanguage.googleapis.com/v1beta/files/${fileId}`;

    // 1. 预检无 jobId 返回 404
    const precheck = await exports.default.fetch(
      `https://worker.test/api/v2/user-audio/transcript?sha256=${sha256}&language=en`,
      { headers: AUTH_HEADERS },
    );
    expect(precheck.status).toBe(404);

    // 2. 获取上传链接（模拟 Gemini Files API 返回 404 未命中）
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () => new Response(null, { status: 404 }),
    );
    const uploadUrlRes = await exports.default.fetch(
      "https://worker.test/api/v2/user-audio/upload-url",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ sha256, mimeType: "audio/mp4", fileSize: 4 }),
      },
    );
    expect(uploadUrlRes.status).toBe(200);
    const uploadInfo = (await uploadUrlRes.json()) as {
      audioExists: boolean;
      uploadUrl: string;
      objectName: string;
      publicUrl: string;
    };
    expect(uploadInfo.audioExists).toBe(false);
    expect(uploadInfo.objectName).toBe(`files/${fileId}`);
    expect(uploadInfo.publicUrl).toBe(expectedFileUri);

    // 2b. 篡改签名拒绝上传
    const tampered = await exports.default.fetch(`${uploadInfo.uploadUrl}0`, {
      method: "PUT",
      headers: { "Content-Type": "audio/mp4", "Content-Length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(tampered.status).toBe(401);

    // 2c. 合法签名 PUT 流式上传至 Gemini Files API
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              "x-goog-upload-url": "https://mock-gemini-upload.test/session-1",
            },
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              file: { name: `files/${fileId}`, uri: expectedFileUri },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );

    const putRes = await exports.default.fetch(uploadInfo.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "audio/mp4", "Content-Length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(putRes.status).toBe(200);

    // 3. 提交后台转录任务
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ id: "v1_bg_job_1", status: "in_progress" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const submitRes = await exports.default.fetch(
      "https://worker.test/api/v2/user-audio/submit-transcription",
      {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          sha256,
          objectName: uploadInfo.objectName,
          publicUrl: uploadInfo.publicUrl,
          mimeType: "audio/mp4",
          language: "en",
          mergeSentences: false,
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    expect(await submitRes.json()).toEqual({
      cached: false,
      jobId: "v1_bg_job_1",
      transcript: null,
    });

    // 4. 轮询状态（in_progress → running，completed → succeeded）
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({ id: "v1_bg_job_1", status: "in_progress" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      )
      .mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({ id: "v1_bg_job_1", status: "completed" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );

    const runningRes = await exports.default.fetch(
      "https://worker.test/api/v2/user-audio/job-status/v1_bg_job_1",
      { headers: AUTH_HEADERS },
    );
    expect(await runningRes.json()).toEqual({ status: "running" });

    const doneRes = await exports.default.fetch(
      "https://worker.test/api/v2/user-audio/job-status/v1_bg_job_1",
      { headers: AUTH_HEADERS },
    );
    expect(await doneRes.json()).toEqual({ status: "succeeded" });

    // 5. 拉取最终字幕（解析 WordInfo 词级时间戳与句子划分）
    const fullText = "Hello world. How are you?";
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            id: "v1_bg_job_1",
            status: "completed",
            steps: [
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: fullText,
                    annotations: [
                      { type: "word_info", text: "Hello", start_offset: "0.0s", end_offset: "0.5s" },
                      { type: "word_info", text: "world.", start_offset: "0.5s", end_offset: "1.1s" },
                      { type: "word_info", start_index: 13, end_index: 16, start_offset: "2.5s", end_offset: "2.8s" },
                      { type: "word_info", text: "are", start_offset: "2.8s", end_offset: "3.1s" },
                      { type: "word_info", text: "you?", start_offset: "3.1s", end_offset: "3.6s" },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const transcriptRes = await exports.default.fetch(
      `https://worker.test/api/v2/user-audio/transcript?sha256=${sha256}&language=en&jobId=v1_bg_job_1&mergeSentences=false`,
      { headers: AUTH_HEADERS },
    );
    expect(transcriptRes.status).toBe(200);
    const transcript = (await transcriptRes.json()) as {
      sentences: Array<{
        text: string;
        startTime: number;
        endTime: number;
        startWordIndex: number;
        endWordIndex: number;
      }>;
      words: Array<{ word: string; startTime: number; endTime: number }>;
      fullText: string;
    };
    expect(transcript.fullText).toBe(fullText);
    expect(transcript.words).toHaveLength(5);
    expect(transcript.words[2]?.word).toBe("How");
    expect(transcript.sentences).toEqual([
      {
        text: "Hello world.",
        startTime: 0,
        endTime: 1.1,
        startWordIndex: 0,
        endWordIndex: 1,
      },
      {
        text: "How are you?",
        startTime: 2.5,
        endTime: 3.6,
        startWordIndex: 2,
        endWordIndex: 4,
      },
    ]);
  });
});
