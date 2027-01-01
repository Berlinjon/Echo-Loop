/**
 * Echo Loop 客户端 NDJSON 协议编解码工具。
 *
 * 对齐客户端 `lib/services/ndjson_object_stream.dart` 与
 * `lib/features/chatbot/services/ndjson_text_stream.dart`：
 * - 对象增量协议：`{"ops":[{"p":[...],"v":...}]}\n` ... `{"done":true}\n`
 * - 文本流协议：`{"meta":{"messageId":"..."}}\n` `{"delta":"..."}\n` ... `{"done":true}\n`
 */

export type PathSegment = string | number;

export interface NdjsonOp {
  p: PathSegment[];
  v: unknown;
}

export const ENTITLEMENT_ACTIVE_HEADERS: Record<string, string> = {
  "x-entitlement-active": "1",
};

const TEXT_ENCODER = new TextEncoder();

/**
 * 将任意 JSON 对象递归展开为客户端 `accumulateNdjsonObject` 所需的叶子 ops 列表。
 */
export function objectToOps(
  value: unknown,
  prefix: PathSegment[] = [],
  out: NdjsonOp[] = [],
): NdjsonOp[] {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      objectToOps(value[i], [...prefix, i], out);
    }
    return out;
  }

  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child !== undefined) {
        objectToOps(child, [...prefix, key], out);
      }
    }
    return out;
  }

  if (prefix.length > 0) {
    out.push({ p: prefix, v: value });
  }
  return out;
}

/**
 * 将结构化对象转为完整 NDJSON 响应（按顶层字段分批输出，末帧附 `{"done":true}`）。
 */
export function buildStructuredNdjsonResponse(
  payload: Record<string, unknown>,
  metaFrame?: Record<string, unknown>,
): Response {
  const lines: string[] = [];

  if (metaFrame) {
    lines.push(JSON.stringify(metaFrame));
  }

  // 按顶层字段分批下发 ops，让客户端 UI 逐段渲染并确保所有字段在 done 前落齐。
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    const ops = objectToOps(value, [key]);
    if (ops.length > 0) {
      lines.push(JSON.stringify({ ops }));
    }
  }

  lines.push(JSON.stringify({ done: true }));

  return new Response(`${lines.join("\n")}\n`, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache",
      ...ENTITLEMENT_ACTIVE_HEADERS,
    },
  });
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
    };
  }>;
}

/**
 * 将上游 OpenAI 兼容 SSE 流实时转换为 Echo Loop NDJSON 流，不整包缓存在内存中。
 */
export function streamOpenAiSseAsNdjson(options: {
  upstreamResponse: Response;
  ctx: ExecutionContext;
  initialFrames?: Record<string, unknown>[];
  onDelta: (delta: string) => Record<string, unknown> | null;
  onErrorLog: (error: unknown) => void;
}): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  const writeFrame = async (frame: Record<string, unknown>): Promise<void> => {
    await writer.write(TEXT_ENCODER.encode(`${JSON.stringify(frame)}\n`));
  };

  const pump = (async () => {
    try {
      if (options.initialFrames) {
        for (const frame of options.initialFrames) {
          await writeFrame(frame);
        }
      }

      const body = options.upstreamResponse.body;
      if (!body) {
        await writeFrame({ __error: "upstream_empty_body" });
        return;
      }

      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const rawLine = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          newlineIndex = buffer.indexOf("\n");

          if (!rawLine || !rawLine.startsWith("data:")) continue;
          const dataText = rawLine.slice(5).trim();
          if (!dataText || dataText === "[DONE]") continue;

          let parsed: OpenAiStreamChunk;
          try {
            parsed = JSON.parse(dataText) as OpenAiStreamChunk;
          } catch {
            continue;
          }

          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length > 0) {
            const frame = options.onDelta(delta);
            if (frame) {
              await writeFrame(frame);
            }
          }
        }
      }

      await writeFrame({ done: true });
    } catch (error) {
      options.onErrorLog(error);
      try {
        await writeFrame({ __error: "stream_failed" });
      } catch {
        // 下游已主动断开取消时忽略写错。
      }
    } finally {
      try {
        await writer.close();
      } catch {
        // 已关闭时忽略。
      }
    }
  })();

  options.ctx.waitUntil(pump);

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache",
      ...ENTITLEMENT_ACTIVE_HEADERS,
    },
  });
}
