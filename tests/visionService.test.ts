// Vision provider chain: primary success, 429 failover, invalid-JSON repair
// call, provider skip without keys, and exhaustion → no_provider.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildEnv } from '../src/lib/buildEnv.js';
import { analyzeSketch, configuredVisionProviders } from '../src/lib/visionService.js';
import { __jsonResponse, __reset, __setFetchMock } from './stubs/sdk.js';

const IMAGE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const validSpec = {
  layoutType: 'U-Shape',
  units: 'mm',
  wings: [{ label: 'left', lengthMm: 3000, depthMm: 600, notes: '' }],
  baseCabinets: [],
  wallCabinets: [],
  tallCabinets: [],
  appliances: [{ type: 'sink', position: 'left', notes: '' }],
  countertop: { material: 'quartz', color: 'white', notes: '' },
  style: { name: 'minimal white', colors: ['white'], materials: ['marble'], lighting: 'ceiling', notes: '' },
  userInstructions: '',
  assumptions: [],
  confidence: 0.9,
};

const KEY_ENVS = ['GEMINI_API_KEY', 'GROQ_API_KEY', 'HF_TOKEN', 'OPENROUTER_API_KEY'];
// Model/base-url overrides must be absent too: several assertions pin the
// default model URLs.
const MODEL_ENVS = [
  'GEMINI_MODEL',
  'GEMINI_BASE_URL',
  'GROQ_VISION_MODEL',
  'GROQ_BASE_URL',
  'HF_VISION_MODEL',
  'HF_VISION_BASE_URL',
  'OPENROUTER_MODEL',
  'OPENROUTER_BASE_URL',
];

// getEnv() falls back to the buildEnv bake (the platform has no process.env),
// so clearing process.env alone would leave keys from a local .env looking
// configured — the chain would then call providers these tests expect to be
// skipped. Tests must clear BOTH stores to model "nothing configured".
function clearVisionEnv(): void {
  const baked = buildEnv as Record<string, string | undefined>;
  for (const key of [...KEY_ENVS, ...MODEL_ENVS]) {
    delete process.env[key];
    delete baked[key];
  }
}

function geminiOk(): unknown {
  return __jsonResponse(200, {
    candidates: [{ content: { parts: [{ text: JSON.stringify(validSpec) }] } }],
  });
}

function openAiOk(content: string): unknown {
  return __jsonResponse(200, { choices: [{ message: { content } }] });
}

interface Call {
  url: string;
  body?: unknown;
}

function recorder(): { calls: Call[]; mock: (url: string, init?: Record<string, unknown>) => Promise<unknown> } {
  const calls: Call[] = [];
  return {
    calls,
    mock: async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, body });
      return dispatch(url, calls);
    },
  };
}

// Set per-test by assigning to this box (keeps the recorder tiny).
const dispatcher: { fn: (url: string, calls: Call[]) => Promise<unknown> } = {
  fn: async () => {
    throw new Error('no dispatcher');
  },
};

function dispatch(url: string, calls: Call[]): Promise<unknown> {
  return dispatcher.fn(url, calls);
}

const request = { image: IMAGE, mimeType: 'image/jpeg', userText: '', rq: 'test-rq' };

describe('analyzeSketch provider chain', () => {
  beforeEach(() => {
    __reset();
    clearVisionEnv();
    process.env.HTTP_BACKOFF_BASE_MS = '0';
    process.env.HTTP_RETRIES = '2';
    dispatcher.fn = async () => {
      throw new Error('no dispatcher');
    };
  });

  afterEach(() => {
    clearVisionEnv();
    delete process.env.HTTP_BACKOFF_BASE_MS;
    delete process.env.HTTP_RETRIES;
    __reset();
  });

  it('returns a normalized spec from the primary provider (gemini)', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    const { calls, mock } = recorder();
    dispatcher.fn = async (url) => {
      if (url.includes('generativelanguage')) return geminiOk();
      throw new Error(`unexpected url ${url}`);
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('gemini');
    expect(result.spec.layoutType).toBe('U-Shape');
    expect(result.attempts).toBe(1);
    expect(calls[0].url).toContain('gemini-2.0-flash:generateContent');
    // The key travels in a header, never the URL.
    expect(calls[0].url).not.toContain('g-key');
  });

  it('fails over to groq after gemini exhausts its 429 retries', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    process.env.GROQ_API_KEY = 'q-key';
    const { calls, mock } = recorder();
    let geminiCalls = 0;
    dispatcher.fn = async (url) => {
      if (url.includes('generativelanguage')) {
        geminiCalls++;
        return __jsonResponse(429, { error: { message: 'rate limited' } });
      }
      if (url.includes('api.groq.com')) return openAiOk(JSON.stringify(validSpec));
      throw new Error(`unexpected url ${url}`);
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('groq');
    expect(geminiCalls).toBe(3); // initial + 2 retries on 429
    expect(calls.some((c) => c.url.includes('api.groq.com'))).toBe(true);
  });

  it('sends exactly one repair call with the issues when JSON is invalid', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    const { calls, mock } = recorder();
    let geminiCalls = 0;
    dispatcher.fn = async (url) => {
      if (url.includes('generativelanguage')) {
        geminiCalls++;
        if (geminiCalls === 1) return __jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] });
        return geminiOk();
      }
      throw new Error(`unexpected url ${url}`);
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('gemini');
    expect(result.attempts).toBe(2);
    expect(geminiCalls).toBe(2);
    const repairBody = calls[1].body as { contents: Array<{ parts: Array<{ text?: string }> }> };
    const repairText = repairBody.contents[0].parts.map((p) => p.text ?? '').join('');
    expect(repairText).toContain('Problems found');
    expect(repairText).toContain('not valid JSON');
    expect(repairText).toContain('not json at all');
  });

  it('moves to the next provider when the repair also fails', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    process.env.GROQ_API_KEY = 'q-key';
    const { mock } = recorder();
    dispatcher.fn = async (url) => {
      if (url.includes('generativelanguage')) {
        return __jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'garbage' }] } }] });
      }
      if (url.includes('api.groq.com')) return openAiOk(JSON.stringify(validSpec));
      throw new Error(`unexpected url ${url}`);
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('groq');
  });

  it('walks gemini → groq → huggingface → openrouter as configured', async () => {
    for (const key of KEY_ENVS) process.env[key] = 'set';
    expect(configuredVisionProviders()).toEqual(['gemini', 'groq', 'huggingface', 'openrouter']);
    const { mock } = recorder();
    dispatcher.fn = async (url) => {
      if (url.includes('openrouter.ai')) return openAiOk(JSON.stringify(validSpec));
      return __jsonResponse(500, { error: 'down' });
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('openrouter');
    expect(result.attempts).toBeGreaterThanOrEqual(4);
  });

  it('throws not_configured when no vision key exists', async () => {
    await expect(analyzeSketch(request)).rejects.toMatchObject({ category: 'not_configured' });
  });

  it('throws no_provider when every configured provider fails', async () => {
    process.env.GEMINI_API_KEY = 'g-key';
    process.env.GROQ_API_KEY = 'q-key';
    __setFetchMock(async () => __jsonResponse(503, { error: 'unavailable' }));
    await expect(analyzeSketch(request)).rejects.toMatchObject({ category: 'no_provider' });
  });

  it('skips providers without keys without counting them as failures', async () => {
    process.env.OPENROUTER_API_KEY = 'o-key';
    const { calls, mock } = recorder();
    dispatcher.fn = async (url) => {
      if (url.includes('openrouter.ai')) return openAiOk(JSON.stringify(validSpec));
      throw new Error(`unexpected url ${url}`);
    };
    __setFetchMock(mock);

    const result = await analyzeSketch(request);
    expect(result.provider).toBe('openrouter');
    expect(calls.every((c) => c.url.includes('openrouter.ai'))).toBe(true);
  });
});
