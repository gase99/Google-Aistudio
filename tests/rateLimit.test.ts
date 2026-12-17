// Rate limiting on the cache store: 5 per 10 minutes per user, window
// expiry, env configuration and fail-open behaviour when the store is down.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkRateLimit, loadRateLimitConfig } from '../src/lib/rateLimit.js';
import { __reset, __setStoresBroken } from './stubs/sdk.js';

const USER = 123456;

describe('rate limit', () => {
  beforeEach(() => {
    __reset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
    process.env.RATE_LIMIT_MAX = '5';
    process.env.RATE_LIMIT_WINDOW_SEC = '600';
    process.env.HTTP_BACKOFF_BASE_MS = '0';
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.RATE_LIMIT_MAX;
    delete process.env.RATE_LIMIT_WINDOW_SEC;
    delete process.env.HTTP_BACKOFF_BASE_MS;
    __reset();
  });

  it('reads configuration from the environment', () => {
    process.env.RATE_LIMIT_MAX = '7';
    process.env.RATE_LIMIT_WINDOW_SEC = '120';
    expect(loadRateLimitConfig()).toEqual({ max: 7, windowSec: 120 });
  });

  it('allows exactly max generations per window, then blocks with a wait time', async () => {
    for (let i = 1; i <= 5; i++) {
      const decision = await checkRateLimit(USER);
      expect(decision.allowed).toBe(true);
      expect(decision.used).toBe(i);
      expect(decision.retryAfterSec).toBe(0);
    }

    const blocked = await checkRateLimit(USER);
    expect(blocked.allowed).toBe(false);
    expect(blocked.used).toBe(6);
    expect(blocked.max).toBe(5);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(600);
  });

  it('keeps users independent', async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit(USER);
    expect((await checkRateLimit(USER)).allowed).toBe(false);
    expect((await checkRateLimit(USER + 1)).allowed).toBe(true);
  });

  it('opens a fresh window after the TTL expires', async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit(USER);
    expect((await checkRateLimit(USER)).allowed).toBe(false);

    // 601 seconds later the window (and its TTL) is gone.
    vi.setSystemTime(new Date(Date.now() + 601_000));
    const after = await checkRateLimit(USER);
    expect(after.allowed).toBe(true);
    expect(after.used).toBe(1);
  });

  it('honours a custom config for one call', async () => {
    const cfg = { max: 2, windowSec: 60 };
    expect((await checkRateLimit(USER, cfg)).allowed).toBe(true);
    expect((await checkRateLimit(USER, cfg)).allowed).toBe(true);
    const third = await checkRateLimit(USER, cfg);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSec).toBeGreaterThan(0);
  });

  it('fails open when the cache store is unavailable', async () => {
    __setStoresBroken(true);
    for (let i = 0; i < 8; i++) {
      const decision = await checkRateLimit(USER);
      expect(decision.allowed).toBe(true);
    }
  });
});
