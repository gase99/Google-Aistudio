// Image chain: img2img success, internal failover, provider chain order,
// non-image payloads, size validation, budgets, and image sniffing.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildEnv } from '../src/lib/buildEnv.js';
import { generateRender, newSeed, sniffImageMeta, validateSketch } from '../src/lib/imageService.js';
import { bytesToBase64 } from '../src/lib/tgcloudAdapter.js';
import { __jsonResponse, __reset, __setFetchMock, __textResponse, __bytesResponse } from './stubs/sdk.js';

const IMAGE_ENVS = ['HF_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'];
// Model/base-url overrides must be absent too: several assertions pin the
// default model ids and hosts in the recorded URLs.
const IMAGE_OVERRIDE_ENVS = [
  'HF_IMG2IMG_MODEL',
  'HF_T2I_MODEL',
  'HF_INFERENCE_BASE_URL',
  'POLLINATIONS_MODEL',
  'POLLINATIONS_BASE_URL',
  'CLOUDFLARE_MODEL',
  'CLOUDFLARE_SDXL_MODEL',
];

// getEnv() falls back to the buildEnv bake (the platform has no process.env),
// so clearing process.env alone would leave keys from a local .env looking
// configured — the chain would then call providers these tests expect to be
// skipped. Tests must clear BOTH stores to model "nothing configured".
function clearImageEnv(): void {
  const baked = buildEnv as Record<string, string | undefined>;
  for (const key of [...IMAGE_ENVS, ...IMAGE_OVERRIDE_ENVS]) {
    delete process.env[key];
    delete baked[key];
  }
}

function makePng(width: number, height: number, minBytes = 4096): Uint8Array {
  const bytes = new Uint8Array(Math.max(minBytes, 64));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function makeJpeg(width: number, height: number, minBytes = 4096): Uint8Array {
  const bytes = new Uint8Array(Math.max(minBytes, 32));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xc0; // SOF0
  bytes[4] = 0x00;
  bytes[5] = 0x11;
  bytes[6] = 0x08;
  bytes[7] = (height >> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (width >> 8) & 0xff;
  bytes[10] = width & 0xff;
  return bytes;
}

function makeWebp(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

const baseRequest = {
  prompt: 'photorealistic L-shaped kitchen, 8k',
  negativePrompt: 'blurry, watermark',
  width: 1024,
  height: 1024,
  seed: 12345,
  purpose: '3d' as const,
  rq: 'img-test',
};

const SKETCH = { bytes: makeJpeg(800, 600), mimeType: 'image/jpeg' };

describe('sniffImageMeta / validateSketch', () => {
  it('reads PNG and JPEG dimensions from magic bytes', () => {
    expect(sniffImageMeta(makePng(1024, 768))).toEqual({ mime: 'image/png', width: 1024, height: 768 });
    expect(sniffImageMeta(makeJpeg(640, 480))).toEqual({ mime: 'image/jpeg', width: 640, height: 480 });
    expect(sniffImageMeta(makeWebp(512, 256))).toEqual({ mime: 'image/webp', width: 512, height: 256 });
  });

  it('returns null for non-image payloads', () => {
    expect(sniffImageMeta(new TextEncoder().encode('<html><body>error</body></html>'))).toBeNull();
    expect(sniffImageMeta(new Uint8Array(4))).toBeNull();
  });

  it('accepts a plausible sketch and rejects junk, tiny and oversized files', () => {
    const jpeg = makeJpeg(1280, 960);
    expect(validateSketch(jpeg, 10 * 1024 * 1024).mime).toBe('image/jpeg');

    const html = new TextEncoder().encode('<html>not an image</html>');
    expect(() => validateSketch(html, 10 * 1024 * 1024)).toThrowError(expect.objectContaining({ category: 'invalid_image' }));

    expect(() => validateSketch(makePng(100, 100), 10 * 1024 * 1024)).toThrowError(
      expect.objectContaining({ category: 'invalid_image' }),
    );

    expect(() => validateSketch(makeJpeg(800, 600), 1000)).toThrowError(
      expect.objectContaining({ category: 'invalid_image' }),
    );
  });
});

describe('generateRender provider chain', () => {
  beforeEach(() => {
    __reset();
    clearImageEnv();
    process.env.HTTP_BACKOFF_BASE_MS = '0';
    process.env.HTTP_RETRIES = '2';
  });

  afterEach(() => {
    clearImageEnv();
    delete process.env.HTTP_BACKOFF_BASE_MS;
    delete process.env.HTTP_RETRIES;
    __reset();
  });

  it('uses HuggingFace img2img with the sketch and reports pixel guidance', async () => {
    process.env.HF_TOKEN = 'hf-key';
    const urls: string[] = [];
    __setFetchMock(async (url) => {
      urls.push(url);
      if (url.includes('instruct-pix2pix')) return __bytesResponse(200, makePng(1024, 1024), 'image/png');
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, sketch: SKETCH });
    expect(result.provider).toBe('huggingface');
    expect(result.mimeType).toBe('image/png');
    expect(result.width).toBe(1024);
    expect(result.layoutReconstructed).toBe(false);
    expect(urls[0]).toContain('timbrooks/instruct-pix2pix');
  });

  it('falls back to HuggingFace text-to-image when img2img is rejected', async () => {
    process.env.HF_TOKEN = 'hf-key';
    __setFetchMock(async (url) => {
      if (url.includes('instruct-pix2pix')) return __jsonResponse(400, { error: 'unsupported input' });
      if (url.includes('FLUX.1-schnell')) return __bytesResponse(200, makePng(1024, 1024), 'image/png');
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, sketch: SKETCH });
    expect(result.provider).toBe('huggingface');
    // T2I means the layout came from the textual spec, not pixel guidance.
    expect(result.layoutReconstructed).toBe(true);
  });

  it('retries 429 with backoff inside the provider before succeeding', async () => {
    process.env.HF_TOKEN = 'hf-key';
    let calls = 0;
    __setFetchMock(async (url) => {
      if (url.includes('FLUX.1-schnell')) {
        calls++;
        if (calls <= 2) return __jsonResponse(429, { error: 'rate limited' });
        return __bytesResponse(200, makePng(1024, 1024), 'image/png');
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, sketch: null });
    expect(result.provider).toBe('huggingface');
    expect(calls).toBe(3);
  });

  it('fails over to Pollinations when HuggingFace is down', async () => {
    process.env.HF_TOKEN = 'hf-key';
    __setFetchMock(async (url) => {
      if (url.includes('api-inference.huggingface.co')) return __jsonResponse(500, { error: 'down' });
      if (url.includes('image.pollinations.ai')) return __bytesResponse(200, makeJpeg(1024, 1024), 'image/jpeg');
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, sketch: SKETCH });
    expect(result.provider).toBe('pollinations');
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.layoutReconstructed).toBe(true);
  });

  it('rejects an HTML body posing as an image and continues to Cloudflare', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct';
    process.env.CLOUDFLARE_API_TOKEN = 'cf-token';
    const png = makePng(1024, 1024);
    __setFetchMock(async (url) => {
      if (url.includes('image.pollinations.ai')) {
        return __textResponse(200, '<html>temporary failure</html>', 'text/html; charset=utf-8');
      }
      if (url.includes('api.cloudflare.com')) {
        return __jsonResponse(200, { success: true, result: { image: bytesToBase64(png) } });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, sketch: null });
    expect(result.provider).toBe('cloudflare');
    expect(result.mimeType).toBe('image/png');
    expect(result.layoutReconstructed).toBe(true);
  });

  it('throws no_provider when every provider fails', async () => {
    __setFetchMock(async () => __jsonResponse(503, { error: 'unavailable' }));
    await expect(generateRender({ ...baseRequest, sketch: null })).rejects.toMatchObject({
      category: 'no_provider',
    });
  });

  it('treats a too-small payload as a provider failure', async () => {
    __setFetchMock(async () => __bytesResponse(200, makePng(1024, 1024, 100), 'image/png'));
    await expect(generateRender({ ...baseRequest, sketch: null })).rejects.toMatchObject({
      category: 'no_provider',
    });
  });

  it('skips the img2img attempt for elevation renders', async () => {
    process.env.HF_TOKEN = 'hf-key';
    const urls: string[] = [];
    __setFetchMock(async (url) => {
      urls.push(url);
      if (url.includes('FLUX.1-schnell')) return __bytesResponse(200, makePng(1024, 1024), 'image/png');
      throw new Error(`unexpected url ${url}`);
    });

    const result = await generateRender({ ...baseRequest, purpose: 'elevation', sketch: SKETCH });
    expect(result.provider).toBe('huggingface');
    expect(urls.every((u) => !u.includes('instruct-pix2pix'))).toBe(true);
  });

  it('stops immediately when the total budget is exhausted', async () => {
    await expect(
      generateRender({ ...baseRequest, sketch: null, budgetMs: -1 }),
    ).rejects.toMatchObject({ category: 'no_provider' });
  });

  it('produces a fresh random seed each call', () => {
    const seeds = new Set([newSeed(), newSeed(), newSeed(), newSeed()]);
    expect(seeds.size).toBeGreaterThan(1);
  });
});
