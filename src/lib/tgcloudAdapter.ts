// src/lib/tgcloudAdapter.ts — the ONLY module that touches the tgcloud
// platform SDK. Everything else (vision, images, flows) goes through these
// helpers, so if the platform renames or reshapes an SDK surface, this file
// is the single place to change.
//
// Platform facts this file adapts to (see the official SDK reference):
//   • outbound HTTP only via `fetch` from `sdk` (30 MiB response cap) —
//     never axios/node-fetch/raw http;
//   • `api.*` performs Bot API calls (the platform owns the token) and
//     `InputFile` uploads multipart bodies;
//   • `kv` (persistent) + `cache` (volatile) with TTLs in seconds;
//   • no timers, no atob/btoa, no Buffer, no URL — shims below degrade
//     gracefully where the isolate lacks primitives (feature-detected).

import { fetch, api, kv, cache, InputFile, BotApiError, CacheError, KvError } from 'sdk';
import { AppError, categorizeStatus, describeError } from './errors.js';
import { httpTuning } from './env.js';
import { log } from './logger.js';

// ── runtime shims ───────────────────────────────────────────────────────────

type TimerHost = {
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

const timerHost = globalThis as unknown as TimerHost;

/** True when the runtime provides timers (Node/tests do; the isolate does not). */
export function hasTimers(): boolean {
  return typeof timerHost.setTimeout === 'function' && typeof timerHost.clearTimeout === 'function';
}

/** Waits `ms`; resolves immediately when the runtime has no timers. */
export function sleep(ms: number): Promise<void> {
  if (ms <= 0 || !hasTimers()) return Promise.resolve();
  return new Promise((resolve) => {
    const handle = timerHost.setTimeout!(() => resolve(), ms);
    void handle;
  });
}

/**
 * Rejects with AppError('timeout') if `promise` outlives `ms`. Without
 * timers the race cannot run — the platform's own request limits apply.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!hasTimers() || ms <= 0) return promise;
  let handle: unknown;
  const guard = new Promise<never>((_, reject) => {
    handle = timerHost.setTimeout!(() => {
      reject(new AppError('timeout', `${label}: no response within ${ms}ms`, { provider: label }));
    }, ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    timerHost.clearTimeout?.(handle);
  }
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Pure base64 encoder (the isolate has no btoa/Buffer). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + B64_ALPHABET[(n >>> 6) & 63] + B64_ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + B64_ALPHABET[(n >>> 6) & 63] + '=';
  }
  return out;
}

/** Pure base64 decoder (the isolate has no atob/Buffer). */
export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_ALPHABET.indexOf(clean[i]);
    const b = B64_ALPHABET.indexOf(clean[i + 1]);
    const c = B64_ALPHABET.indexOf(clean[i + 2]);
    const d = B64_ALPHABET.indexOf(clean[i + 3]);
    const n = (a << 18) | (b << 12) | ((c & 63) << 6) | (d & 63);
    out[o++] = (n >>> 16) & 255;
    if (c !== -1 && o < out.length) out[o++] = (n >>> 8) & 255;
    if (d !== -1 && o < out.length) out[o++] = n & 255;
  }
  return out;
}

/** UTF-8 encode/decode through the runtime's TextEncoder/TextDecoder. */
export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** Builds a URL with a query string without the URL API (absent on the isolate). */
export function buildUrl(
  base: string,
  query?: Record<string, string | number | boolean | undefined | null>,
): string {
  if (!query) return base;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  if (parts.length === 0) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${parts.join('&')}`;
}

/** Platform response cap (sdk/fetch rejects anything larger). */
export const MAX_HTTP_BYTES = 30 * 1024 * 1024;

// ── HTTP ────────────────────────────────────────────────────────────────────

export type HttpAs = 'json' | 'text' | 'bytes';

export interface HttpResult {
  status: number;
  ok: boolean;
  url: string;
  contentType: string;
  /** Raw body text (json/text modes); '' in bytes mode. */
  text: string;
  /** Parsed body (json mode, null when unparseable). */
  json: unknown;
  /** Body bytes (bytes mode only). */
  bytes: Uint8Array | null;
}

export interface HttpRequestOptions {
  /** Used in logs and errors, e.g. 'gemini' — never a secret. */
  service: string;
  /** Absolute request URL (query is appended separately). */
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  /** JSON body; sets Content-Type unless already present. */
  json?: unknown;
  /** Raw body (string or bytes). */
  body?: string | Uint8Array;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Per-attempt timeout; defaults to HTTP_TIMEOUT_MS (30 s). */
  timeoutMs?: number;
  /** Retries on 429/503/504/408 and network errors; defaults to HTTP_RETRIES. */
  retries?: number;
  /** How to read the body once. */
  as?: HttpAs;
  /** Statuses treated as success besides 2xx. */
  allowStatus?: number[];
  /** Request id for structured logs. */
  rq?: string;
  /** Overrides the total-attempt deadline (used by imageService budgets). */
  deadlineMs?: number;
}

function headersOf(res: { headers: { get(name: string): string | null } }): Record<string, string> {
  const out: Record<string, string> = {};
  // sdk exposes get/has/keys/entries; we only need a few well-known ones.
  for (const name of ['content-type', 'retry-after', 'x-error']) {
    const value = res.headers.get(name);
    if (value) out[name] = value;
  }
  return out;
}

async function readBody(res: {
  text(): Promise<string>;
  body: AsyncIterable<Uint8Array>;
}, as: HttpAs, contentType: string): Promise<{ text: string; json: unknown; bytes: Uint8Array | null }> {
  if (as === 'bytes') {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_HTTP_BYTES) {
        throw new AppError('too_large', 'HTTP response exceeded the 30 MiB platform cap');
      }
      chunks.push(chunk);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return { text: '', json: null, bytes: out };
  }
  const text = await res.text();
  if (as === 'text') return { text, json: null, bytes: null };
  try {
    return { text, json: JSON.parse(text), bytes: null };
  } catch {
    return { text, json: null, bytes: null };
  }
}

function isRetryable(status: number): boolean {
  return status === 429 || status === 503 || status === 504 || status === 408;
}

function retryDelayMs(res: { headers: { get(name: string): string | null } } | null, attempt: number): number {
  const tuning = httpTuning();
  if (tuning.backoffBaseMs <= 0) return 0;
  const header = res ? res.headers.get('retry-after') : null;
  const seconds = header ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 10) * 1000;
  return tuning.backoffBaseMs * 2 ** attempt;
}

/**
 * The bot's only HTTP entry point: sdk `fetch` + timeout + exponential
 * backoff on 429/503 (+ Retry-After) + category-mapped errors. Never logs
 * headers or bodies (they may carry keys); logs status and latency only.
 */
export async function httpRequest(options: HttpRequestOptions): Promise<HttpResult> {
  const {
    service,
    method = 'GET',
    headers = {},
    json,
    body,
    query,
    as = 'json',
    allowStatus = [],
    rq,
    deadlineMs,
  } = options;
  const tuning = httpTuning();
  const retries = options.retries ?? tuning.retries;
  const finalUrl = buildUrl(options.url, query);
  const outgoingHeaders: Record<string, string> = { ...headers };
  let payload: string | Uint8Array | undefined;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    if (!hasHeader(outgoingHeaders, 'content-type')) outgoingHeaders['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    payload = body;
  }

  const started = Date.now();
  let attempt = 0;
  let lastError: AppError | null = null;

  for (;;) {
    const elapsed = Date.now() - started;
    const budgetLeft = deadlineMs !== undefined ? deadlineMs - elapsed : Number.POSITIVE_INFINITY;
    if (budgetLeft <= 0) {
      throw new AppError('timeout', `${service}: total budget exhausted`, { provider: service });
    }
    const perAttempt = Math.max(1, Math.min(options.timeoutMs ?? tuning.timeoutMs, budgetLeft));

    let res: Awaited<ReturnType<typeof fetch>> | null = null;
    try {
      res = await withTimeout(
        fetch(finalUrl, { method, headers: outgoingHeaders, body: payload }),
        perAttempt,
        service,
      );
      const responseHeaders = headersOf(res);
      const ok = res.ok || allowStatus.includes(res.status);

      if (ok) {
        const bodyParts = await readBody(res, as, responseHeaders['content-type'] ?? '');
        log('debug', {
          event: 'http.ok',
          rq,
          provider: service,
          status: res.status,
          latencyMs: Date.now() - started,
          as,
        });
        return {
          status: res.status,
          ok: res.ok,
          url: res.url || finalUrl,
          contentType: responseHeaders['content-type'] ?? '',
          ...bodyParts,
        };
      }

      // Read the error body for a safe, truncated detail.
      let detail = '';
      try {
        const errText = await res.text();
        detail = errText.slice(0, 400);
      } catch {
        detail = '';
      }
      lastError = new AppError(categorizeStatus(res.status), `${service}: HTTP ${res.status}`, {
        provider: service,
        status: res.status,
        detail,
      });

      if (isRetryable(res.status) && attempt < retries) {
        const delay = retryDelayMs({ headers: { get: (n) => res!.headers.get(n) } }, attempt);
        log('warn', {
          event: 'http.retry',
          rq,
          provider: service,
          status: res.status,
          attempt: attempt + 1,
          delayMs: delay,
          latencyMs: Date.now() - started,
        });
        await sleep(delay);
        attempt++;
        continue;
      }
      log('warn', {
        event: 'http.fail',
        rq,
        provider: service,
        status: res.status,
        category: lastError.category,
        latencyMs: Date.now() - started,
      });
      throw lastError;
    } catch (err) {
      if (err instanceof AppError && (err.category === 'too_large' || (err.status !== undefined && err.category !== 'timeout'))) {
        throw err; // already categorized HTTP failure (thrown above) or unrecoverable body
      }
      // Network error or timeout.
      lastError =
        err instanceof AppError
          ? err
          : new AppError('provider_outage', `${service}: ${describeError(err)}`, {
              provider: service,
              cause: err,
            });
      if (attempt < retries) {
        const delay = retryDelayMs(null, attempt);
        log('warn', {
          event: 'http.retry',
          rq,
          provider: service,
          category: lastError.category,
          attempt: attempt + 1,
          delayMs: delay,
          latencyMs: Date.now() - started,
        });
        await sleep(delay);
        attempt++;
        continue;
      }
      log('warn', {
        event: 'http.fail',
        rq,
        provider: service,
        category: lastError.category,
        latencyMs: Date.now() - started,
        msg: lastError.message,
      });
      throw lastError;
    }
  }
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/** JSON request helper: returns the parsed body (unknown) — shape stays with the caller. */
export async function httpJson<T = unknown>(options: HttpRequestOptions): Promise<T> {
  const result = await httpRequest({ ...options, as: 'json' });
  return result.json as T;
}

/** Binary request helper (provider images). */
export async function httpBytes(options: HttpRequestOptions): Promise<HttpResult> {
  return httpRequest({ ...options, as: 'bytes' });
}

// ── key-value stores (kv / cache) ───────────────────────────────────────────

/**
 * Persistent state (last KitchenSpec, pending sketch, style prefs) through
 * `kv`. Storage refusals degrade to a miss + warn log: the flow must keep
 * working when a value is unavailable.
 */
export async function kvGet<T>(key: string): Promise<T | null> {
  try {
    return await kv.get<T>(key);
  } catch (err) {
    log('warn', { event: 'kv.get.failed', key, category: err instanceof CacheError || err instanceof KvError ? err.type : 'unknown', msg: describeError(err) });
    return null;
  }
}

export async function kvSet(key: string, value: unknown, ttlSec?: number): Promise<boolean> {
  try {
    return await kv.set(key, value, ttlSec !== undefined ? { ttl: ttlSec } : undefined);
  } catch (err) {
    log('warn', { event: 'kv.set.failed', key, msg: describeError(err) });
    return false;
  }
}

export async function kvDelete(key: string): Promise<boolean> {
  try {
    return await kv.delete(key);
  } catch (err) {
    log('warn', { event: 'kv.delete.failed', key, msg: describeError(err) });
    return false;
  }
}

/** Volatile read (rate limiting, locks). A miss — or a refusal — is null. */
export async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    return await cache.get<T>(key);
  } catch (err) {
    log('warn', { event: 'cache.get.failed', key, msg: describeError(err) });
    return null;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSec?: number): Promise<boolean> {
  try {
    return await cache.set(key, value, ttlSec !== undefined ? { ttl: ttlSec } : undefined);
  } catch (err) {
    log('warn', { event: 'cache.set.failed', key, msg: describeError(err) });
    return false;
  }
}

export async function cacheAdd(key: string, value: unknown, ttlSec?: number): Promise<boolean> {
  try {
    return await cache.add(key, value, ttlSec !== undefined ? { ttl: ttlSec } : undefined);
  } catch (err) {
    log('warn', { event: 'cache.add.failed', key, msg: describeError(err) });
    return false;
  }
}

/** Atomic counter; a refusal is reported as null (callers fail open). */
export async function cacheIncr(key: string, delta: number, ttlSec?: number): Promise<number | null> {
  try {
    return await cache.incr(key, delta, ttlSec !== undefined ? { ttl: ttlSec } : undefined);
  } catch (err) {
    log('warn', { event: 'cache.incr.failed', key, msg: describeError(err) });
    return null;
  }
}

// ── Telegram (through the platform's api) ───────────────────────────────────

export interface SendTextOptions {
  /** grammY inline keyboard (or any reply_markup object). */
  replyMarkup?: unknown;
  /** Bot API parse mode; HTML is what the Persian copy uses. */
  parse_mode?: 'HTML';
}

/** Sends a text message; throws BotApiError on failure (caller maps it). */
export async function sendText(chatId: number, text: string, options: SendTextOptions = {}): Promise<number> {
  const result = await api.sendMessage({
    chat_id: chatId,
    text,
    ...(options.parse_mode ? { parse_mode: options.parse_mode } : {}),
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup as never } : {}),
  });
  return result.message_id;
}

export interface SendPhotoOptions {
  caption?: string;
  replyMarkup?: unknown;
  /** Forces a document upload (non-JPEG/PNG payloads, oversized files). */
  forceDocument?: boolean;
}

/**
 * Uploads image bytes via the platform's InputFile (multipart). JPEG/PNG up
 * to the 10 MB photo limit go as a photo; anything else falls back to a
 * document (50 MB limit) so webp/oversized renders still arrive.
 */
export async function sendImage(
  chatId: number,
  bytes: Uint8Array,
  mime: string,
  filename: string,
  options: SendPhotoOptions = {},
): Promise<number> {
  const fitsPhoto = (mime === 'image/jpeg' || mime === 'image/png') && bytes.length <= 10 * 1024 * 1024;
  const file = new InputFile(bytes, filename, { type: mime });
  if (!options.forceDocument && fitsPhoto) {
    const result = await api.sendPhoto({
      chat_id: chatId,
      photo: file,
      ...(options.caption ? { caption: options.caption } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup as never } : {}),
    });
    return result.message_id;
  }
  const result = await api.sendDocument({
    chat_id: chatId,
    document: file,
    ...(options.caption ? { caption: options.caption } : {}),
    ...(options.replyMarkup ? { reply_markup: options.replyMarkup as never } : {}),
  });
  return result.message_id;
}

/** Edits a message in place; "not modified" (400) is not an error. */
export async function editText(
  chatId: number,
  messageId: number,
  text: string,
  options: SendTextOptions = {},
): Promise<void> {
  try {
    await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text,
      ...(options.parse_mode ? { parse_mode: options.parse_mode } : {}),
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup as never } : {}),
    });
  } catch (err) {
    if (err instanceof BotApiError && err.code === 400 && /not modified/i.test(err.description)) return;
    throw err;
  }
}

/** Deletes a message; a race (already gone) is swallowed. */
export async function deleteMessageSafe(chatId: number, messageId: number): Promise<void> {
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
  } catch (err) {
    if (err instanceof BotApiError && err.code === 400) return;
    log('warn', { event: 'telegram.delete.failed', chatId, msg: describeError(err) });
  }
}

/** Acknowledges a callback query (always call this before slow work). */
export async function answerCallback(
  callbackQueryId: string,
  text?: string,
  alert = false,
): Promise<void> {
  await api.answerCallbackQuery({
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
    ...(text ? { show_alert: alert } : {}),
  });
}

/** Downloads a Telegram file fully into memory by file_id (max 20 MB). */
export async function downloadTelegramFile(fileId: string, maxBytes: number, rq?: string): Promise<Uint8Array> {
  const started = Date.now();
  try {
    const bytes = await withTimeout(api.getFileContent(fileId), 30_000, 'telegram.getFile');
    if (bytes.length > maxBytes) {
      throw new AppError('invalid_image', `file is ${bytes.length} bytes, limit is ${maxBytes}`, {
        status: 400,
      });
    }
    log('debug', { event: 'telegram.file.downloaded', rq, latencyMs: Date.now() - started, bytes: bytes.length });
    return bytes;
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof BotApiError) {
      throw new AppError('invalid_image', `getFile failed: ${err.description}`, { status: err.code, cause: err });
    }
    throw new AppError('provider_outage', `getFile: ${describeError(err)}`, { cause: err });
  }
}
