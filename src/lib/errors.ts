// src/lib/errors.ts — one error type for the whole bot, categorised so the
// Telegram layer can always answer with a precise Persian message.

/** Machine-readable failure categories; mapped to Persian text in persianMessages.ts. */
export type ErrorCategory =
  | 'quota' // provider rate limit / quota exhausted (429, safety blocks)
  | 'auth' // provider rejected the key (401/403)
  | 'timeout' // provider or network exceeded the deadline
  | 'provider_outage' // provider 5xx / unreachable / unexpected payload
  | 'too_large' // response exceeded the platform's 30 MiB fetch cap
  | 'invalid_image' // uploaded photo is not a usable sketch image
  | 'invalid_input' // request rejected as malformed by a provider
  | 'rate_limited' // per-user generation limit reached
  | 'not_configured' // no API key available for the required provider chain
  | 'no_provider' // every configured provider failed
  | 'unknown';

export interface AppErrorOptions {
  /** Provider name (gemini, groq, hf, pollinations, cloudflare, …). */
  provider?: string;
  /** Underlying HTTP status, when there was one. */
  status?: number;
  /** Seconds until the caller may retry (rate limits). */
  retryAfterSec?: number;
  /** Safe, secret-free detail for logs (never sent to the user verbatim). */
  detail?: string;
  cause?: unknown;
}

/** The single error type thrown by services and flows. */
export class AppError extends Error {
  readonly category: ErrorCategory;
  readonly provider?: string;
  readonly status?: number;
  readonly retryAfterSec?: number;
  readonly detail?: string;

  constructor(category: ErrorCategory, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.category = category;
    this.provider = options.provider;
    this.status = options.status;
    this.retryAfterSec = options.retryAfterSec;
    this.detail = options.detail;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** Maps an HTTP status to a failure category (used by the HTTP layer). */
export function categorizeStatus(status: number): ErrorCategory {
  if (status === 429) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_outage';
  return 'invalid_input';
}

/** True when `value` is one of our errors (works across realms too). */
export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** Category of any thrown value, for logging and user-facing fallbacks. */
export function categoryOf(value: unknown): ErrorCategory {
  return isAppError(value) ? value.category : 'unknown';
}

/** A short, secret-free description of any thrown value (safe to log). */
export function describeError(value: unknown): string {
  if (value instanceof AppError) {
    const parts = [value.message];
    if (value.provider) parts.push(`provider=${value.provider}`);
    if (value.status) parts.push(`status=${value.status}`);
    if (value.detail) parts.push(value.detail);
    return parts.join(' | ');
  }
  if (value instanceof Error) return value.message;
  return String(value);
}
