// src/lib/imageService.ts — sketch/text → render through a resilient
// provider chain: HuggingFace (img2img with the sketch when possible, then
// FLUX.1-schnell T2I) → Pollinations.ai → Cloudflare Workers AI.
//
// Every provider gets a 30 s deadline, exponential backoff on 429/503 and a
// bounded total budget; a failure (or a payload that is not a plausible
// image) fails over to the next provider. Responses are sniffed from their
// magic bytes — MIME, width and height are validated before anything is sent
// to Telegram. `layoutReconstructed: true` tells the user the layout came
// from the textual KitchenSpec rather than pixel guidance.

import { AppError, describeError } from './errors.js';
import { getEnv, httpTuning } from './env.js';
import { log } from './logger.js';
import {
  base64ToBytes,
  bytesToBase64,
  httpRequest,
  utf8Decode,
  type HttpResult,
} from './tgcloudAdapter.js';

export type RenderPurpose = '3d' | 'elevation';

export interface RenderRequest {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  seed: number;
  /** Original sketch for image-to-image guidance, when available. */
  sketch?: { bytes: Uint8Array; mimeType: string } | null;
  purpose: RenderPurpose;
  rq: string;
  /** Total chain budget; providers are skipped once exhausted. */
  budgetMs?: number;
}

export interface RenderResult {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  provider: string;
  model: string;
  /** True when no image-to-image guidance was applied (layout from text). */
  layoutReconstructed: boolean;
}

export interface ImageMeta {
  mime: string;
  width: number;
  height: number;
}

// ── image sniffing (pure TS — no sharp/native modules) ─────────────────────

/** Reads magic bytes: JPEG/PNG/WebP with real dimensions where cheap. */
export function sniffImageMeta(bytes: Uint8Array): ImageMeta | null {
  if (bytes.length < 16) return null;

  // PNG: 8-byte signature, IHDR width/height at 16/20 (big-endian).
  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngSig.every((b, i) => bytes[i] === b)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
  }

  // JPEG: SOI + scan segments for a SOFn frame header.
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1];
      // Standalone markers without a length field.
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
        return { mime: 'image/jpeg', width, height };
      }
      if (length < 2) return { mime: 'image/jpeg', width: 0, height: 0 };
      offset += 2 + length;
    }
    return { mime: 'image/jpeg', width: 0, height: 0 };
  }

  // WebP: RIFF….WEBP; dimensions only from VP8X/VP8L headers (best effort).
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
      // VP8X: canvas size is 24-bit little-endian at bytes 24..29.
      const width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
      const height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
      return { mime: 'image/webp', width, height };
    }
    return { mime: 'image/webp', width: 0, height: 0 };
  }

  return null;
}

/** Minimum plausible size for a photographed sketch. */
export const MIN_SKETCH_EDGE = 320;

/**
 * Validates a downloaded sketch: real image MIME, enough pixels to read,
 * within the Telegram photo limit. Throws AppError('invalid_image').
 */
export function validateSketch(bytes: Uint8Array, maxBytes: number): ImageMeta {
  if (bytes.length === 0) throw new AppError('invalid_image', 'empty file');
  if (bytes.length > maxBytes) {
    throw new AppError('invalid_image', `file is ${bytes.length} bytes, limit ${maxBytes}`);
  }
  const meta = sniffImageMeta(bytes);
  if (!meta || (meta.mime !== 'image/jpeg' && meta.mime !== 'image/png' && meta.mime !== 'image/webp')) {
    throw new AppError('invalid_image', 'unsupported or unreadable image format');
  }
  if (meta.width > 0 && meta.height > 0 && (meta.width < MIN_SKETCH_EDGE || meta.height < MIN_SKETCH_EDGE)) {
    throw new AppError('invalid_image', `image is ${meta.width}×${meta.height}, too small to analyze`);
  }
  return meta;
}

// ── response validation ─────────────────────────────────────────────────────

const MIN_RENDER_BYTES = 3 * 1024;
const MIN_RENDER_EDGE = 384;

function validateRender(result: HttpResult, provider: string): ImageMeta {
  const meta = sniffImageMeta(result.bytes ?? new Uint8Array(0));
  if (!meta) {
    const head = utf8Head(result.bytes);
    throw new AppError('provider_outage', `${provider}: response is not an image (${head})`, { provider });
  }
  if (meta.mime !== 'image/jpeg' && meta.mime !== 'image/png' && meta.mime !== 'image/webp') {
    throw new AppError('provider_outage', `${provider}: unsupported image MIME ${meta.mime}`, { provider });
  }
  if ((result.bytes?.length ?? 0) < MIN_RENDER_BYTES) {
    throw new AppError('provider_outage', `${provider}: payload too small to be a render`, { provider });
  }
  if (meta.width > 0 && meta.height > 0 && (meta.width < MIN_RENDER_EDGE || meta.height < MIN_RENDER_EDGE)) {
    throw new AppError('provider_outage', `${provider}: render is ${meta.width}×${meta.height}`, { provider });
  }
  return meta;
}

function utf8Head(bytes: Uint8Array | null): string {
  if (!bytes) return 'no body';
  const text = new TextDecoder().decode(bytes.slice(0, 120)).replace(/\s+/g, ' ');
  return text.slice(0, 80);
}

// ── provider adapters ───────────────────────────────────────────────────────

interface ProviderOutcome {
  result: HttpResult;
  model: string;
  /** True only when the provider applied pixel guidance from the sketch. */
  img2imgUsed: boolean;
}

/** HuggingFace: instruct-pix2pix img2img with the sketch, else FLUX T2I. */
async function tryHuggingFace(request: RenderRequest): Promise<ProviderOutcome> {
  const key = getEnv('HF_TOKEN')!;
  const base = (getEnv('HF_INFERENCE_BASE_URL') ?? 'https://api-inference.huggingface.co/models').replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${key}` };
  // Pixel guidance only makes sense for the 3D render, never the CAD elevation.
  const sketch = request.purpose === '3d' ? request.sketch : null;

  if (sketch) {
    const model = getEnv('HF_IMG2IMG_MODEL') ?? 'timbrooks/instruct-pix2pix';
    try {
      const result = await httpRequest({
        service: 'huggingface-img2img',
        url: `${base}/${model}`,
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        json: {
          inputs: request.prompt,
          parameters: {
            image: `data:${sketch.mimeType};base64,${bytesToBase64(sketch.bytes)}`,
          },
          options: { wait_for_model: true },
        },
        as: 'bytes',
        rq: request.rq,
        timeoutMs: timeoutFor(request),
        deadlineMs: deadlineFor(request),
      });
      validateRender(result, 'huggingface');
      log('info', { event: 'image.provider', rq: request.rq, provider: 'huggingface', model, purpose: request.purpose, img2img: true });
      return { result, model, img2imgUsed: true };
    } catch (err) {
      // img2img shape unsupported / model cold — fall through to T2I below.
      log('warn', {
        event: 'image.img2img_failed',
        rq: request.rq,
        provider: 'huggingface',
        model,
        category: err instanceof AppError ? err.category : 'unknown',
        msg: describeError(err),
      });
    }
  }

  const model = getEnv('HF_T2I_MODEL') ?? 'black-forest-labs/FLUX.1-schnell';
  const result = await httpRequest({
    service: 'huggingface',
    url: `${base}/${model}`,
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    json: {
      inputs: request.negativePrompt
        ? `${request.prompt}\nNegative prompt: ${request.negativePrompt}`
        : request.prompt,
      options: { wait_for_model: true },
    },
    as: 'bytes',
    rq: request.rq,
    timeoutMs: timeoutFor(request),
    deadlineMs: deadlineFor(request),
  });
  validateRender(result, 'huggingface');
  log('info', { event: 'image.provider', rq: request.rq, provider: 'huggingface', model, purpose: request.purpose });
  return { result, model, img2imgUsed: false };
}

/** Pollinations.ai — keyless FLUX endpoint; text-to-image only. */
async function tryPollinations(request: RenderRequest): Promise<ProviderOutcome> {
  const base = (getEnv('POLLINATIONS_BASE_URL') ?? 'https://image.pollinations.ai').replace(/\/+$/, '');
  const model = getEnv('POLLINATIONS_MODEL') ?? 'flux';
  const url = `${base}/prompt/${encodeURIComponent(request.prompt)}`;
  const result = await httpRequest({
    service: 'pollinations',
    url,
    method: 'GET',
    query: {
      width: request.width,
      height: request.height,
      seed: request.seed,
      model,
      nologo: 'true',
    },
    as: 'bytes',
    rq: request.rq,
    timeoutMs: timeoutFor(request),
    deadlineMs: deadlineFor(request),
  });
  validateRender(result, 'pollinations');
  log('info', { event: 'image.provider', rq: request.rq, provider: 'pollinations', model, purpose: request.purpose });
  return { result, model, img2imgUsed: false };
}

/** Cloudflare Workers AI — FLUX.1-schnell, then SDXL as a second attempt. */
async function tryCloudflare(request: RenderRequest): Promise<ProviderOutcome> {
  const accountId = getEnv('CLOUDFLARE_ACCOUNT_ID')!;
  const token = getEnv('CLOUDFLARE_API_TOKEN')!;
  const primary = getEnv('CLOUDFLARE_MODEL') ?? '@cf/black-forest-labs/flux-1-schnell';
  const secondary = getEnv('CLOUDFLARE_SDXL_MODEL') ?? '@cf/stabilityai/stable-diffusion-xl-base-1.0';

  const attempt = async (model: string): Promise<ProviderOutcome> => {
    const body =
      model.includes('sdxl') || model.includes('stable-diffusion')
        ? {
            prompt: request.prompt,
            ...(request.negativePrompt ? { negative_prompt: request.negativePrompt } : {}),
          }
        : { prompt: request.prompt, seed: request.seed };
    const result = await httpRequest({
      service: 'cloudflare',
      url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      json: body,
      as: 'bytes',
      rq: request.rq,
      timeoutMs: timeoutFor(request),
      deadlineMs: deadlineFor(request),
    });
    // Workers AI answers JSON `{ result: { image: "<base64>" } }` — convert.
    if (result.contentType.includes('json')) {
      let parsed: { result?: { image?: string }; errors?: Array<{ message?: string }> } | null = null;
      try {
        parsed = JSON.parse(utf8Decode(result.bytes ?? new Uint8Array(0)));
      } catch {
        parsed = null;
      }
      if (parsed?.errors?.length) {
        throw new AppError('provider_outage', `cloudflare: ${parsed.errors[0].message ?? 'error'}`, {
          provider: 'cloudflare',
        });
      }
      const image = parsed?.result?.image;
      if (!image) throw new AppError('provider_outage', 'cloudflare: no image in response', { provider: 'cloudflare' });
      const bytes = base64ToBytes(image);
      const synthetic = { ...result, bytes, text: '', json: null } as HttpResult;
      validateRender(synthetic, 'cloudflare');
      log('info', { event: 'image.provider', rq: request.rq, provider: 'cloudflare', model, purpose: request.purpose });
      return { result: synthetic, model, img2imgUsed: false };
    }
    validateRender(result, 'cloudflare');
    log('info', { event: 'image.provider', rq: request.rq, provider: 'cloudflare', model, purpose: request.purpose });
    return { result, model, img2imgUsed: false };
  };

  try {
    return await attempt(primary);
  } catch (err) {
    log('warn', {
      event: 'image.provider_failed',
      rq: request.rq,
      provider: 'cloudflare',
      model: primary,
      category: err instanceof AppError ? err.category : 'unknown',
      msg: describeError(err),
    });
    return attempt(secondary);
  }
}

// ── budget helpers ──────────────────────────────────────────────────────────

const DEFAULT_BUDGET_MS = 90_000;

function budgetOf(request: RenderRequest): number {
  return request.budgetMs ?? DEFAULT_BUDGET_MS;
}

function timeoutFor(request: RenderRequest): number {
  const tuning = httpTuning();
  const elapsed = Date.now() - requestStarted(request);
  return Math.max(1_000, Math.min(tuning.timeoutMs, budgetOf(request) - elapsed));
}

function deadlineFor(request: RenderRequest): number {
  const elapsed = Date.now() - requestStarted(request);
  return Math.max(1_000, budgetOf(request) - elapsed);
}

// The chain stamps `_started` once; kept off the public interface.
interface StampedRequest extends RenderRequest {
  _started?: number;
}

function requestStarted(request: RenderRequest): number {
  const stamped = request as StampedRequest;
  if (stamped._started === undefined) stamped._started = Date.now();
  return stamped._started;
}

// ── orchestration ───────────────────────────────────────────────────────────

/**
 * Runs the image provider chain. Text-to-image is always available; only a
 * successful HuggingFace img2img run keeps `layoutReconstructed` false.
 * Throws AppError('not_configured') when nothing can be attempted and
 * AppError('no_provider') when every provider failed.
 */
export async function generateRender(request: RenderRequest): Promise<RenderResult> {
  requestStarted(request); // start the budget clock

  type Attempt = { name: string; run: () => Promise<ProviderOutcome> };
  const attempts: Attempt[] = [];
  if (getEnv('HF_TOKEN')) attempts.push({ name: 'huggingface', run: () => tryHuggingFace(request) });
  attempts.push({ name: 'pollinations', run: () => tryPollinations(request) });
  if (getEnv('CLOUDFLARE_ACCOUNT_ID') && getEnv('CLOUDFLARE_API_TOKEN')) {
    attempts.push({ name: 'cloudflare', run: () => tryCloudflare(request) });
  }

  if (attempts.length === 0) {
    throw new AppError('not_configured', 'no image provider configured', {
      detail: 'set HF_TOKEN, or CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN (Pollinations is keyless and always available)',
    });
  }

  const failures: string[] = [];
  for (const attempt of attempts) {
    if (Date.now() - requestStarted(request) >= budgetOf(request)) {
      failures.push('budget exhausted');
      break;
    }
    const started = Date.now();
    try {
      const outcome = await attempt.run();
      const meta = sniffImageMeta(outcome.result.bytes ?? new Uint8Array(0))!;
      const hasSketch = request.purpose === '3d' && request.sketch != null;
      return {
        bytes: outcome.result.bytes!,
        mimeType: meta.mime,
        width: meta.width,
        height: meta.height,
        provider: attempt.name,
        model: outcome.model,
        layoutReconstructed: !(outcome.img2imgUsed && hasSketch),
      };
    } catch (err) {
      const category = err instanceof AppError ? err.category : 'unknown';
      failures.push(`${attempt.name}: ${describeError(err)}`);
      log('warn', {
        event: 'image.provider_failed',
        rq: request.rq,
        provider: attempt.name,
        category,
        latencyMs: Date.now() - started,
        msg: describeError(err),
      });
    }
  }

  throw new AppError('no_provider', 'all image providers failed', { detail: failures.join(' | ') });
}

/** Fresh random seed for a render variation (platform crypto is available). */
export function newSeed(): number {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return buffer[0];
}
