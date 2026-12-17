// src/lib/rateLimit.ts — per-user generation limit on the volatile `cache`
// store: max N generations per rolling window (default 5 per 10 minutes).
//
// Two keys per user: a window record with an explicit expiry (so we can
// report the remaining wait) and an atomic counter. `incr` keeps the
// original TTL on an existing key, which is exactly the window semantics we
// want. Cache values may vanish at any moment — every path degrades to
// "allowed" rather than breaking the flow.

import { getEnvInt } from './env.js';
import { log } from './logger.js';
import { cacheAdd, cacheGet, cacheIncr, cacheSet } from './tgcloudAdapter.js';

export interface RateLimitConfig {
  max: number;
  windowSec: number;
}

export interface RateDecision {
  allowed: boolean;
  used: number;
  max: number;
  /** Seconds until the window frees up (0 when allowed). */
  retryAfterSec: number;
}

/** RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_SEC from the environment. */
export function loadRateLimitConfig(): RateLimitConfig {
  return {
    max: getEnvInt('RATE_LIMIT_MAX', 5, { min: 1, max: 1000 }),
    windowSec: getEnvInt('RATE_LIMIT_WINDOW_SEC', 600, { min: 10, max: 86_400 }),
  };
}

interface WindowRecord {
  expiresAt: number;
}

function windowKey(userId: number): string {
  return `k3d:rlw:${userId}`;
}

function counterKey(userId: number): string {
  return `k3d:rlc:${userId}`;
}

/**
 * Registers one generation attempt against the user's window.
 * Call once per generation (analysis, regeneration, 2D elevation).
 */
export async function checkRateLimit(userId: number, config: RateLimitConfig = loadRateLimitConfig()): Promise<RateDecision> {
  const now = Math.floor(Date.now() / 1000);
  const wKey = windowKey(userId);
  const cKey = counterKey(userId);

  const existing = await cacheGet<WindowRecord>(wKey);
  const active =
    existing !== null &&
    typeof existing.expiresAt === 'number' &&
    existing.expiresAt > now;

  if (!active) {
    // Start (or restart) the window. add() only wins when the key is absent.
    const record: WindowRecord = { expiresAt: now + config.windowSec };
    const won = await cacheAdd(wKey, record, config.windowSec);
    if (won) {
      await cacheSet(cKey, 1, config.windowSec);
      return { allowed: true, used: 1, max: config.max, retryAfterSec: 0 };
    }
    // Lost a race: another request created the window — recount from it.
    const fresh = await cacheGet<WindowRecord>(wKey);
    const expiresAt =
      fresh && typeof fresh.expiresAt === 'number' && fresh.expiresAt > now
        ? fresh.expiresAt
        : now + config.windowSec;
    const used = (await cacheIncr(cKey, 1, config.windowSec)) ?? 1;
    const allowed = used <= config.max;
    return {
      allowed,
      used,
      max: config.max,
      retryAfterSec: allowed ? 0 : Math.max(1, expiresAt - now),
    };
  }

  const used = (await cacheIncr(cKey, 1, config.windowSec)) ?? 1;
  const allowed = used <= config.max;
  if (!allowed) {
    log('info', { event: 'ratelimit.blocked', userId, used, max: config.max, retryAfterSec: existing.expiresAt - now });
  }
  return {
    allowed,
    used,
    max: config.max,
    retryAfterSec: allowed ? 0 : Math.max(1, existing.expiresAt - now),
  };
}
