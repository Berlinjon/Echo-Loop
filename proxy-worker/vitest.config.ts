import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          LLM_BASE_URL: "https://mock-llm.test/v1",
          LLM_MODEL: "deepseek-flash",
          LLM_API_KEY: "test-llm-key",
          GEMINI_API_KEY: "test-gemini-key",
          GEMINI_TRANSCRIBE_MODEL: "gemini-transcribe-1",
          PROXY_ACCESS_TOKEN: "test-proxy-token",
          UPSTREAM_API_BASE_URL: "https://mock-upstream.test",
        },
      },
    }),
  ],
});
