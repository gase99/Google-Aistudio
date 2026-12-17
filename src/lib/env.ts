// src/lib/env.ts — the one place that reads configuration.
//
// The tgcloud isolate has no process.env API, so `scripts/sync-env.mjs` bakes
// `.env` into `buildEnv.ts` at install/build time. When a runtime environment
// does exist (local development, tests, a future platform env API) it wins,
// so tests can configure providers through process.env. Secrets are never
// hardcoded and never logged — only `isConfigured()` booleans are reported.

import { buildEnv } from './buildEnv.js';

type RuntimeEnvHost = { process?: { env?: Record<string, string | undefined> } };

// Live reference: later assignments to process.env are visible to getEnv().
const runtimeEnv = (globalThis as unknown as RuntimeEnvHost).process?.env;

/** Resolves `name` from the runtime environment, falling back to the bake. */
export function getEnv(name: string): string | undefined {
  const runtime = runtimeEnv?.[name];
  if (runtime !== undefined && runtime !== '') return runtime;
  const baked = buildEnv[name];
  return baked !== undefined && baked !== '' ? baked : undefined;
}

/** True when the variable exists and is not empty. */
export function isConfigured(name: string): boolean {
  return getEnv(name) !== undefined;
}

/** Reads an integer env var within [min, max], or `fallback`. */
export function getEnvInt(
  name: string,
  fallback: number,
  opts: { min?: number; max?: number } = {},
): number {
  const raw = getEnv(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const int = Math.floor(value);
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  return Math.min(Math.max(int, min), max);
}

/** Shared HTTP tuning (per-provider timeouts, retries, backoff). */
export interface HttpTuning {
  timeoutMs: number;
  retries: number;
  backoffBaseMs: number;
}

export function httpTuning(): HttpTuning {
  return {
    timeoutMs: getEnvInt('HTTP_TIMEOUT_MS', 30_000, { min: 1_000, max: 120_000 }),
    retries: getEnvInt('HTTP_RETRIES', 2, { min: 0, max: 5 }),
    backoffBaseMs: getEnvInt('HTTP_BACKOFF_BASE_MS', 500, { min: 0, max: 10_000 }),
  };
}

/** Render size for generated images. */
export function renderSize(): { width: number; height: number } {
  return {
    width: getEnvInt('RENDER_WIDTH', 1024, { min: 256, max: 2048 }),
    height: getEnvInt('RENDER_HEIGHT', 1024, { min: 256, max: 2048 }),
  };
}
