# AGENTS.md

Orientation for AI assistants (and humans) working in this project. The full
platform SDK reference ships with the CLI at `node_modules/@tgcloud/cli/src/templates/docs/tgcloud-sdk.md`.

## What this project is

**Kitchen3D-AI-Bot** — a Telegram Serverless (tgcloud) bot in **TypeScript +
grammY**: it reads a hand-drawn kitchen sketch, extracts a Zod-validated
`KitchenSpec`, and generates a photorealistic 3D render (plus an optional 2D
technical elevation) through free AI provider chains, answering in Persian.

## Layout

| Path | What it is |
|---|---|
| `src/handlers/<update_type>.ts` | One file per update type; default export is `toHandler(bot, '<type>')`. Builds to `tgcloud/handlers/<type>.js`. |
| `src/lib/**` | Shared code (bot, flows, services). Builds to `tgcloud/lib/**.js`. |
| `src/types/tgcloud-sdk-extras.d.ts` | Ambient typings for `kv`/`cache` (script file — do not add imports/exports at top level). |
| `tgcloud/` | **Generated** by `npm run build` — gitignored, never edit. |
| `scripts/sync-env.mjs` | Bakes `.env` → `src/lib/buildEnv.ts` (gitignored). Runs on install/typecheck/build. |
| `tests/` | vitest suites; `tests/stubs/sdk.ts` is aliased as `sdk`. |

## Rules that bite

- **Runtime is a bare V8 isolate**: no `process`, `Buffer`, `atob/btoa`, `URL`,
  `setTimeout`, dynamic `import()`, Node built-ins. Everything platform-facing
  goes through `src/lib/tgcloudAdapter.ts`; timeouts/backoff feature-detect
  timers and degrade to immediate retries on the platform.
- **Import project modules with relative paths ending in `.js`**; the SDK is
  imported by name (`from 'sdk'`).
- **Only `sdk` and project modules exist at runtime** — no npm imports in
  `src/` beyond type-only ones (`grammy`, `zod` are bundled at build time).
- **Secrets**: never hardcode or log keys. They come from `.env` →
  `buildEnv.ts` (gitignored) with `process.env` preferred when present.
- **All outbound HTTP** must use the platform `fetch` via `httpRequest()` in
  the adapter — never axios/node-fetch/http.
- **State**: `kv` for persistent per-user state (TTL), `cache` for rate
  limiting. No filesystem, no in-process globals between requests.
- **Copy**: every user-facing string lives in `src/lib/persianMessages.ts`
  (Persian, RTL, HTML-escaped where dynamic).

## Commands

```
npm run typecheck   # sync-env + tsc (src) + tsc (tests)
npm test            # vitest — mocked sdk, no network
npm run build       # sync-env + tgcloud-grammy build → tgcloud/
npx tgcloud login   # link the bot (BotFather → Serverless → CLI Access)
npx tgcloud push    # deploy (or: npm run deploy = typecheck + build + push)
npx tgcloud run handlers/message '{ ...update payload... }'
```

After changing provider endpoints or schemas, run `npm test` first; after any
`src/` change, `npm run build` must stay green (it validates handler names
against update types).
