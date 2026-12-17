# Kitchen3D-AI-Bot 🍳📷 → 🖼️

A production-grade **Telegram serverless bot** for [Telegram Serverless (tgcloud)](https://core.telegram.org/bots/serverless) that turns a **hand-drawn kitchen sketch** (isometric/perspective drawing with handwritten dimensions) into:

1. a **structured kitchen specification** (layout, wings, cabinets, appliances, dimensions in mm),
2. a **photorealistic 3D kitchen render** matching the sketch and the user's style,
3. a **concise Persian summary** of everything that was extracted,
4. optionally, a **clean 2D technical elevation** with dimensions in millimeters.

Built with **TypeScript (strict)**, **[grammY](https://grammy.dev/)** and the official tgcloud toolchain (`@grammyjs/tgcloud` + `@tgcloud/cli`). No Docker, no Python, no FastAPI, no aiogram, no Redis, no persistent server.

```
photo + caption ─▶ vision chain ─▶ KitchenSpec (Zod) ─▶ prompt builder ─▶ image chain ─▶ Telegram
                  Gemini→Groq→HF→OpenRouter            (mm-normalized)    HF→Pollinations→CF
```

## Features

- 📐 **Accurate extraction** — strict Zod `KitchenSpec` schema; L/U/Straight/Island layouts, wing lengths, base/wall/tall cabinets, sink/hob/hood/oven/fridge/dishwasher, countertop, style, confidence, assumptions. Dimensions normalized to **millimeters** (cm sketches are converted ×10 with a recorded assumption; Persian digits are tolerated).
- 🧠 **Free AI vision chain with failover** — Gemini (primary) → Groq → HuggingFace (Qwen2-VL) → OpenRouter. JSON-only output, one **repair retry** with the concrete schema issues, then automatic failover. Keys are optional per provider: only configured ones run.
- 🖼️ **Image chain with failover** — HuggingFace **img2img** (instruct-pix2pix, sketch as pixel guidance) → FLUX.1-schnell T2I → **Pollinations.ai** (keyless) → **Cloudflare Workers AI** (FLUX → SDXL). 30 s per provider, exponential backoff on 429/503 (honouring `Retry-After`), total budget, MIME/dimension validation of every payload.
- 🇮🇷 **Persian RTL UX** — `/start`, `/help`, style keyboard (مدرن خاکستری تیره / چوبی روشن / مینیمال سفید / صنعتی / سبک دلخواه), live status edits, precise Persian errors per failure category, Persian-digit summaries.
- 🔘 **Inline buttons** — 🔄 تولید مجدد · 🎨 تغییر سبک · 📐 نقشه فنی ۲بعدی · 🖼 ارسال اسکچ جدید (callback data strictly validated).
- ⚡ **Rate limiting** — 5 generations / 10 minutes / user on the volatile `cache` store with TTL, atomic `incr`, remaining wait reported.
- 💾 **Stateless runtime** — persistent state (last `KitchenSpec`, pending sketch, style preference) in `kv` with TTLs; everything else is in-memory. No `fs`, no Redis/SQLite-in-process, no global mutable state between requests.
- 🔒 **Safety** — secrets only from environment variables (never hardcoded, never logged), structured JSON logs with request ids and redaction, HTML-escaped user text, webhook managed by the platform.

## Project structure

Official tgcloud layout — TypeScript sources in `src/`, build output in `tgcloud/` (gitignored):

| Path | What it is |
|---|---|
| `src/handlers/message.ts` | → `tgcloud/handlers/message.js` — one line: `toHandler(bot, 'message')` |
| `src/handlers/callback_query.ts` | → `tgcloud/handlers/callback_query.js` — inline buttons |
| `src/lib/bot.ts` | grammY bot: commands, filters, `bot.catch` |
| `src/lib/flows.ts` | All Telegram UX + the analysis → render → summary pipeline |
| `src/lib/tgcloudAdapter.ts` | **The only module touching the platform `sdk`** (`fetch`, `api`, `kv`, `cache`, `InputFile`) + runtime shims (base64, timeouts, sleep) |
| `src/lib/visionService.ts` | Vision provider chain + JSON extraction/repair |
| `src/lib/imageService.ts` | Image provider chain + image sniffing/validation |
| `src/lib/kitchenSpec.ts` | Zod schema, JSON guide, parsing, cm→mm normalization |
| `src/lib/promptBuilder.ts` | 3D positive/negative prompts, 2D elevation prompt, Persian summary |
| `src/lib/rateLimit.ts` | Per-user window limit on `cache` |
| `src/lib/state.ts` | `kv`-backed per-user state with TTLs |
| `src/lib/persianMessages.ts` | Every user-facing Persian string |
| `src/lib/env.ts` + `src/lib/buildEnv.ts` | Secret/config resolution (`.env` → build-time bake) |
| `src/types/tgcloud-sdk-extras.d.ts` | Typings for `kv`/`cache` (per official SDK reference) |
| `scripts/sync-env.mjs` | Bakes `.env` into `src/lib/buildEnv.ts` (gitignored) |
| `tests/` | vitest suites + in-memory `sdk` stub (mocked fetch/api/kv/cache) |

## Quick start

```bash
# 1. Install (also bakes .env → src/lib/buildEnv.ts)
npm install

# 2. Configure your keys
cp .env.example .env        # then edit .env — at least ONE vision key (e.g. GEMINI_API_KEY)

# 3. Verify
npm run typecheck           # tsc (strict, isolate-only typings for src/)
npm test                    # 55 unit tests, mocked tgcloud SDK
npm run build               # src/ → tgcloud/ (official tgcloud-grammy build)

# 4. Deploy
npx tgcloud login           # link the bot: BotFather → your bot → Serverless → CLI Access
npx tgcloud push            # deploy handlers + lib to Telegram Serverless
# (or the convenience wrapper: npm run deploy = typecheck + build + push)
```

Try it without deploying:

```bash
npx tgcloud run handlers/message '{ chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false, first_name: "U" }, text: "/start", message_id: 1, date: 0 }'
```

## Environment variables (`.env`)

> **How secrets reach tgcloud.** The tgcloud isolate currently exposes **no runtime `process.env` API** (see the platform README), so `scripts/sync-env.mjs` bakes your `.env` into `src/lib/buildEnv.ts` at install/build time. That generated file is **gitignored**, `.env` is **gitignored**, `TGCLOUD_TOKEN` is stripped before baking, and `src/lib/env.ts` still prefers a real `process.env` whenever one exists (local dev, tests, a future platform env API). Nothing is ever hardcoded in source, committed, or logged.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | no | — | **Not used on tgcloud** (the platform owns the bot token). Kept for optional local harnesses only. |
| `GEMINI_API_KEY` | one vision key | — | Primary sketch analysis (free tier: https://aistudio.google.com/apikey) |
| `GEMINI_MODEL` | no | `gemini-2.0-flash` | Gemini model id |
| `GEMINI_BASE_URL` | no | `https://generativelanguage.googleapis.com/v1beta` | |
| `GROQ_API_KEY` | no | — | Vision fallback 1 (free tier: https://console.groq.com/keys) |
| `GROQ_VISION_MODEL` | no | `meta-llama/llama-4-scout-17b-16e-instruct` | Vision-capable Llama |
| `HF_TOKEN` | no | — | Vision fallback 2 **and** primary image provider |
| `HF_VISION_MODEL` | no | `Qwen/Qwen2-VL-7B-Instruct` | |
| `OPENROUTER_API_KEY` | no | — | Vision fallback 3 (free models: `…:free` suffix) |
| `OPENROUTER_MODEL` | no | `qwen/qwen2.5-vl-72b-instruct:free` | |
| `HF_T2I_MODEL` | no | `black-forest-labs/FLUX.1-schnell` | Image T2I |
| `HF_IMG2IMG_MODEL` | no | `timbrooks/instruct-pix2pix` | Image-to-image with the sketch |
| `POLLINATIONS_BASE_URL` / `POLLINATIONS_MODEL` | no | `https://image.pollinations.ai` / `flux` | Keyless image fallback |
| `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` | no | — | Image fallback 2 (Workers AI) |
| `CLOUDFLARE_MODEL` / `CLOUDFLARE_SDXL_MODEL` | no | FLUX.1-schnell / SDXL-base-1.0 | |
| `RATE_LIMIT_MAX` | no | `5` | Generations per user per window |
| `RATE_LIMIT_WINDOW_SEC` | no | `600` | Window length (seconds) |
| `RENDER_WIDTH` / `RENDER_HEIGHT` | no | `1024` | Output size |
| `HTTP_TIMEOUT_MS` / `HTTP_RETRIES` / `HTTP_BACKOFF_BASE_MS` | no | `30000` / `2` / `500` | Per-provider HTTP tuning |

## AI chains

### Vision / sketch analysis (`src/lib/visionService.ts`)

| # | Provider | Endpoint style | Notes |
|---|---|---|---|
| 1 | **Gemini** | `generateContent` + inline base64 image, `x-goog-api-key` header (never in the URL), `responseMimeType: application/json` | primary |
| 2 | **Groq** | OpenAI-compatible chat completions with `image_url` data part | |
| 3 | **HuggingFace** | Inference API chat completions (Qwen2-VL) | |
| 4 | **OpenRouter** | OpenAI-compatible, free vision model | |

Per provider: **attempt → validate (Zod) → one repair call carrying the exact issues → next provider**. HTTP 429/503 retry with exponential backoff *inside* the provider first. Output must be one JSON object; fences and surrounding prose are stripped; `units: "cm"` triggers ×10 conversion to mm with a Persian assumption.

### Image generation (`src/lib/imageService.ts`)

| # | Provider | Mode |
|---|---|---|
| 1 | **HuggingFace** | img2img (sketch as pixel guidance, only for the 3D render) → FLUX.1-schnell T2I |
| 2 | **Pollinations.ai** | keyless FLUX T2I with a detailed spatial prompt + seed |
| 3 | **Cloudflare Workers AI** | FLUX.1-schnell → SDXL (JSON base64 or binary responses) |

Every payload is **sniffed from magic bytes** (PNG/JPEG/WebP dimensions parsed in pure TS — no `sharp`, no native modules) and rejected if it is not a plausible image (HTML error pages, < 3 KB, < 384 px). When no img2img run succeeds, the summary tells the user in Persian that the layout was reconstructed from the textual analysis (`layoutReconstructed`).

## Platform constraints honored

- **All HTTP** goes through the platform `fetch` (`sdk/fetch`, 30 MiB cap enforced, oversized responses abort). No `axios`, `node-fetch`, `http/https`.
- **Telegram file transfer** via `api.getFileContent(file_id)` (in-memory bytes) and uploads via `InputFile` (multipart) through `api.sendPhoto`/`api.sendDocument`.
- **Stateless**: `kv` (persistent, TTL) for specs/pending/prefs, `cache` (volatile, TTL) for rate limiting. No filesystem in runtime code — `fs` appears only in `scripts/sync-env.mjs`, which runs locally at install/build time.
- **No timers on the isolate**: timeouts/backoff feature-detect `setTimeout` (active in Node/tests); on the platform retries run immediately — the official docs state timers do not exist there, so nothing is invented.
- **No bare globals**: no `Buffer`, `atob/btoa`, `URL`, `structuredClone`, `process` — all shimmed in `tgcloudAdapter.ts`.
- **Webhook** is created and refreshed by the platform from the deployed handlers (`npx tgcloud webhook` shows its state) — no manual secret handling needed.
- **Errors**: every failure is categorized (`quota`, `timeout`, `invalid_image`, `provider_outage`, `not_configured`, `no_provider`, …), logged as structured JSON with a request id, and answered with a specific Persian message. `bot.catch` + a flow guard guarantee **no unhandled rejections**.

## Telegram UX

| Step | Behaviour |
|---|---|
| `/start`, `/help` | Persian welcome & guide (RTL, HTML-formatted) |
| Photo **without** caption (and no saved style) | Style keyboard: مدرن خاکستری تیره · چوبی روشن · مینیمال سفید · صنعتی · سبک دلخواه |
| Photo **with** caption (or saved style) | `⏳ در حال تحلیل دقیق نقشه و ابعاد...` → render → Persian summary + buttons |
| سبک دلخواه | Free-text style: the next message becomes the style (and instructions) |
| 🔄 تولید مجدد | New render from the stored spec (re-downloads the sketch for img2img when possible) |
| 🎨 تغییر سبک | Style keyboard → restyle spec → re-render + updated summary |
| 📐 نقشه فنی ۲بعدی | Orthographic CAD elevation with mm dimensions |
| 🖼 ارسال اسکچ جدید | Clears spec/pending (style preference kept) |
| Rate limit | `⏳ سقف تولید (۵ مورد در ۱۰ دقیقه) پر شد…` + remaining wait |

## Testing

```bash
npm test
```

55 unit tests across five suites, running against an **in-memory mock of the tgcloud SDK** (`tests/stubs/sdk.ts`, aliased as `sdk` by vitest):

- `kitchenSpec` — schema validation, JSON extraction, cm→mm, Persian digits, confidence, repair issues
- `promptBuilder` — 3D/negative/elevation prompts, Persian summary labels/digits/HTML escaping
- `visionService` — primary success, 429 failover, repair-call payload, key skipping, exhaustion
- `imageService` — img2img success, internal T2I fallback, retries, HTML/too-small rejection, budgets, sniffing
- `rateLimit` — window semantics, expiry, config, fail-open when the store is down

## Troubleshooting

**Free-tier quotas**
- *Gemini 429 / RESOURCE_EXHAUSTED* — free tier has per-minute and daily caps; the chain fails over to Groq/HF/OpenRouter automatically. Create more keys or wait out the window (`GEMINI_MODEL` can point at any available model id).
- *Groq 429* — rate limits reset quickly; retries with backoff happen before failover.
- *HuggingFace 503 "model is loading"* — cold start; `options.wait_for_model` is already set; if it still fails the chain moves on. A gateway timeout usually means the free instance is overloaded.
- *Pollinations 429 / slow* — keyless service; lower `RENDER_WIDTH/HEIGHT` or configure Cloudflare as the next hop.
- *Cloudflare 402/10036* — Workers AI free allotment exhausted; unset the CF vars to skip it.

**Model ids drift** — every model/base URL is an env var (`.env.example` shows current defaults). A retired id shows up as 404/`model_not_found` in the structured logs (`event: vision.provider_failed`).

**Image size limits** — Telegram photos ≤ 10 MB (the bot validates `file_size` before download and falls back to `sendDocument` for other MIME types), `getFile` ≤ 20 platform MB, `sdk/fetch` responses ≤ 30 MiB (enforced, oversized → `too_large`). There is no local re-encoding (`sharp` is not available on the isolate); the largest Telegram photo size is used as-is.

**Invalid or unreadable sketch** — must be sent as **Photo** (not as a file/document), ≥ 320 px on each edge, JPEG/PNG/WebP. Anything else gets `🖼 تصویر ارسالی معتبر نیست…`.

**`TASK_NOT_FOUND` / webhook questions** — this bot uses no tasks; the webhook is platform-managed. `npx tgcloud webhook` shows URL/allowed-updates sync, `npx tgcloud webhook sync` repairs drift (e.g. after a raw `setWebhook`).

**Secrets on the platform** — if a fresh clone fails with `not_configured`, run `npm install` (or any `npm run …`) with `.env` present so `buildEnv.ts` is regenerated, then rebuild and push. Never commit `.env` or `src/lib/buildEnv.ts`.

**Build refuses to overwrite `tgcloud/…`** — that file is hand-written (the official builder protects unknown files). Remove it or move its code into `src/`.

## Acceptance criteria

1. ✅ Deploys with `npm run build` + `npx tgcloud login` + `npx tgcloud push` (official scaffold, `tgcloud-grammy build` verified locally).
2. ✅ `/start` and `/help` answer in Persian.
3. ✅ Photo + Persian/English caption → analysis → generated image + Persian dimension summary.
4. ✅ Valid `KitchenSpec` JSON with L-shape, wings, tall oven tower, sink/hob/wall cabinets, mm dimensions (schema + normalization tests).
5. ✅ Layout-preserving prompts; 2D elevation on demand; reconstructed-layout notice when only T2I was possible.
6. ✅ Provider fallback with backoff on 429/503 (unit-tested for both chains).
7. ✅ `cache`-based rate limiting, `kv` state with TTL, in-memory images only.
8. ✅ No Python/FastAPI/aiogram/Docker/Redis/`fs`-at-runtime/`axios`/`node-fetch`.
9. ✅ TypeScript strict, Zod-validated, async-safe, structured-logged, no unhandled rejections.

## License

MIT
