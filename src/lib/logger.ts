// src/lib/logger.ts — structured JSON logs with one line per event.
//
// Rules: never log tokens, API keys, raw image bytes or full photos; every
// string that might carry provider text passes through `redact`. Events carry
// a request id (`rq`) so one user action can be traced across vision, image
// and Telegram calls.

import { describeError } from './errors.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEvent {
  /** Event name, e.g. 'vision.attempt', 'image.provider', 'telegram.send'. */
  event: string;
  /** Request id tying every line of one user action together. */
  rq?: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
  status?: number;
  category?: string;
  userId?: number;
  chatId?: number;
  attempts?: number;
  msg?: string;
  [key: string]: unknown;
}

/** Patterns that must never reach the logs, replaced with '[redacted]'. */
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g, // OpenAI/Groq/xAI-style keys
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, // Authorization headers
  /AIza[0-9A-Za-z_-]{8,}/g, // Google API keys
  /ghp_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /hf_[A-Za-z0-9]{20,}/g, // HuggingFace tokens
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack-style tokens
  /\b\d{6,}:[A-Za-z0-9_-]{30,}/g, // Telegram bot tokens (id:secret)
];

/** Strips anything token-shaped from a string before logging. */
export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

function serialize(key: string, value: unknown): unknown {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return '[bytes]';
  if (value instanceof Error) return redact(describeError(value));
  if (typeof value === 'string') return redact(value);
  if (typeof value === 'bigint') return String(value);
  return value;
}

/** Writes one structured line. Levels map to console.log/warn/error. */
export function log(level: LogLevel, event: LogEvent): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...event }, serialize);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/** Fresh request id for one user action. */
export function newRequestId(): string {
  return crypto.randomUUID();
}
