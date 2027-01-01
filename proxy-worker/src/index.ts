/**
 * Echo Loop 自建 AI 中转 Cloudflare Worker 入口。
 */

import { type ProxyEnv, routeRequest } from "./handlers";

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const startMs = Date.now();
    const url = new URL(request.url);
    const response = await routeRequest(request, env as ProxyEnv, ctx);

    console.log(
      JSON.stringify({
        message: "request_completed",
        method: request.method,
        path: url.pathname,
        status: response.status,
        durationMs: Date.now() - startMs,
      }),
    );

    return response;
  },
} satisfies ExportedHandler<Env>;
