# Echo Loop 自建 AI 中转服务（Cloudflare Workers）

本目录是完全独立的 Cloudflare Workers 中转层，用于将 Echo Loop 客户端的 AI 与语音识别请求转发到你自己的 **DeepSeek** / **Gemini** API，避免客户端大量侵入式改动，方便后续持续同步官方 `echo-loop/Echo-Loop` 更新。

## 已接管的接口

- **权益与账号占位**：`GET /api/entitlements`、`GET /api/v1/me/usage`、`GET/PATCH /api/v1/me/profile`、`GET/PUT /api/v1/me/preferences`、`PUT /api/v1/me/onboarding`
- **文本类 AI（流式 NDJSON，支持 DeepSeek / Gemini）**：
  - `POST /api/v1/stream/translate`（句子翻译，实时流式）
  - `POST /api/v1/stream/analyze`（句子语法/词汇/听力解析）
  - `POST /api/v1/stream/sense-groups`（长难句意群拆分）
  - `POST /api/v1/stream/lookup-word`（AI 单词释义）
  - `POST /api/v1/stream/lookup-phrase`（AI 短语释义）
  - `POST /api/v1/stream/chat/sentence`（AI 学习助手，实时流式）
  - `POST /api/v1/evaluate-review-basic-transcript` / `POST /api/v1/stream/evaluate-review-transcript`（复述文本评估）
- **语音识别与云端字幕转录（Gemini Transcribe 1，零 R2 依赖）**：
  - `POST /api/v1/evaluate-listen-repeat`（跟读云端识别）
  - `POST /api/v1/evaluate-review-basic` / `POST /api/v1/stream/evaluate-review`（音频复述评估：先转文字再由文本 LLM 评估）
  - `POST /api/v2/user-audio/upload-url`、`PUT /api/v2/user-audio/upload/:fileId`、`POST /api/v2/user-audio/submit-transcription`、`GET /api/v2/user-audio/job-status/:jobId`、`GET /api/v2/user-audio/transcript`（通过 Gemini Files API 流式上传 + `gemini-transcribe-1` 后台词级时间戳转录与自动分句）
- **其余公开接口**（词典、精选播客、客户端配置等）：剥离自建令牌后自动透传至官方后端。

## 1. 选择模型（DeepSeek / Gemini 随时切换）

编辑 `wrangler.jsonc` 中的 `vars`：

### 方案 1：文本用 DeepSeek + 语音/字幕用 Gemini（默认）
```jsonc
"vars": {
  "LLM_BASE_URL": "https://api.deepseek.com/v1",
  "LLM_MODEL": "deepseek-flash",
  "GEMINI_TRANSCRIBE_MODEL": "gemini-transcribe-1",
  "UPSTREAM_API_BASE_URL": "https://www.echo-loop.top"
}
```
此时需分别配置 `LLM_API_KEY`（DeepSeek Key）和 `GEMINI_API_KEY`（Gemini Key）。

### 方案 2：文本 + 语音/字幕全部用 Gemini（只需 1 个 Key）
```jsonc
"vars": {
  "LLM_BASE_URL": "https://generativelanguage.googleapis.com/v1beta/openai",
  "LLM_MODEL": "gemini-3.1-flash-lite",
  "GEMINI_TRANSCRIBE_MODEL": "gemini-transcribe-1",
  "UPSTREAM_API_BASE_URL": "https://www.echo-loop.top"
}
```
此时只配置 `LLM_API_KEY`（Gemini Key）即可，Worker 会自动复用它调用 `gemini-transcribe-1`（无需重复设置 `GEMINI_API_KEY`）。

## 2. 部署到 Cloudflare Workers

```bash
cd proxy-worker
npm install
npx wrangler login

# 写入密钥（不要写进 wrangler.jsonc）
npx wrangler secret put LLM_API_KEY
# 若文本用 DeepSeek、语音用 Gemini，再额外设置 GEMINI_API_KEY：
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put PROXY_ACCESS_TOKEN

# 部署
npm run deploy
```

部署后会获得类似 `https://echo-loop-byok-proxy.<你的子域>.workers.dev` 的地址。

> 国内网络直接访问 `*.workers.dev` 可能不稳定，建议在 Cloudflare 后台给该 Worker 绑定一个自己的自定义域名。

## 3. 配置 Echo Loop 客户端并编译

### 推荐：与官方原版共存（`dev` flavor）

项目已内置 `dev` flavor（Android 包名 `app.echoloop.dev`、桌面名 `Echo Loop Dev`；iOS 包名 `top.echo-loop.dev`），安装后不会与官方 App 发生签名冲突，且 Android 会自动使用 debug 证书签名，无需自备正式 keystore。

在仓库根目录复制 `.dev.env`（已加入 `.gitignore`，不会提交）：

```env
API_BASE_URL=https://你的中转域名
API_CHINA_BASE_URL=https://你的中转域名
SELF_HOSTED_API_TOKEN=与上方 PROXY_ACCESS_TOKEN 完全一致的随机字符串
```

编译共存版：

```bash
# Android APK（产物：build/app/outputs/flutter-apk/app-dev-release.apk）
flutter build apk --release --flavor dev --dart-define-from-file=.dev.env

# iOS（需在 Mac + Xcode 用个人 Apple ID 签名安装）
flutter build ios --release --flavor dev --dart-define-from-file=.dev.env

# macOS
flutter build macos --release --dart-define-from-file=.dev.env
```

> **迁移原有学习数据**：安装好 **Echo Loop Dev** 后，先在原官方 App 内打开「**设置 → 备份与恢复**」导出备份，再到共存版中导入恢复即可保留全部素材、收藏和复习进度。

### 可选：使用正式包名替换编译（`prod` flavor）

如果你有自己的签名配置并希望使用正式包名，可改用 `.prod.env` 与 `--flavor prod`：

```bash
flutter build apk --release --flavor prod --dart-define-from-file=.prod.env
```

## 4. 后续如何同步官方更新

```bash
git fetch upstream
git checkout main
git merge upstream/main
git checkout custom/byok-proxy
git merge main
```
