// src/lib/visionService.ts — sketch → KitchenSpec through a resilient
// provider chain: Gemini (primary) → Groq → HuggingFace → OpenRouter.
//
// Per provider: one JSON-extraction call, and when the response fails schema
// validation exactly ONE repair call with the concrete Zod issues; a hard
// failure (429/503/timeout/…) moves straight to the next provider. Keys come
// from the environment (src/lib/env.ts); providers without a key are skipped
// without counting as a failure. Every attempt is logged with the request id,
// provider, latency and category — never the image or the key.

import { AppError, describeError } from './errors.js';
import { getEnv, httpTuning } from './env.js';
import { KITCHEN_SPEC_JSON_GUIDE, normalizeKitchenSpec, parseVisionOutput, type KitchenSpec } from './kitchenSpec.js';
import { log, newRequestId } from './logger.js';
import { bytesToBase64, httpRequest } from './tgcloudAdapter.js';

export interface VisionRequest {
  image: Uint8Array;
  mimeType: string;
  /** The user's caption / style instructions (Persian or English). */
  userText: string;
  /** Explicit style chosen on the keyboard (Persian name), if any. */
  styleHint?: string | null;
  rq?: string;
}

export interface VisionResult {
  spec: KitchenSpec;
  provider: string;
  model: string;
  attempts: number;
  latencyMs: number;
}

type ProviderCall = (args: {
  key: string;
  model: string;
  prompt: string;
  request: VisionRequest;
}) => Promise<string>;

interface VisionProvider {
  name: string;
  keyEnv: string;
  modelEnv: string;
  defaultModel: string;
  call: ProviderCall;
}

// ── provider adapters ───────────────────────────────────────────────────────

function openAiChatMessages(request: VisionRequest, prompt: string): unknown[] {
  const dataUrl = `data:${request.mimeType};base64,${bytesToBase64(request.image)}`;
  return [
    { role: 'system', content: 'You are a kitchen architectural draughtsman. Output only valid JSON.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
  ];
}

function firstTextFromOpenAi(data: unknown): string {
  const record = data as {
    choices?: Array<{ message?: { content?: unknown } }>;
    error?: { message?: string };
  };
  if (record?.error?.message) throw new AppError('invalid_input', record.error.message);
  const content = record?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : String((part as { text?: string }).text ?? '')))
      .join('');
  }
  throw new AppError('provider_outage', 'response has no choices[0].message.content');
}

const gemini: VisionProvider = {
  name: 'gemini',
  keyEnv: 'GEMINI_API_KEY',
  modelEnv: 'GEMINI_MODEL',
  defaultModel: 'gemini-2.0-flash',
  async call({ key, model, prompt, request }) {
    const base = (getEnv('GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const data = await httpRequest({
      service: 'gemini',
      url: `${base}/models/${model}:generateContent`,
      method: 'POST',
      // The key travels in a header, never in the URL.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      json: {
        contents: [
          {
            parts: [
              { inline_data: { mime_type: request.mimeType, data: bytesToBase64(request.image) } },
              { text: prompt },
            ],
          },
        ],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      },
      as: 'json',
      rq: request.rq,
    });
    const record = data.json as {
      promptFeedback?: { blockReason?: string };
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    if (record?.promptFeedback?.blockReason) {
      throw new AppError('quota', `Gemini blocked the request: ${record.promptFeedback.blockReason}`, { provider: 'gemini' });
    }
    const text = record?.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
    if (!text.trim()) throw new AppError('provider_outage', 'Gemini returned no candidate text');
    return text;
  },
};

const groq: VisionProvider = {
  name: 'groq',
  keyEnv: 'GROQ_API_KEY',
  modelEnv: 'GROQ_VISION_MODEL',
  defaultModel: 'meta-llama/llama-4-scout-17b-16e-instruct',
  async call({ key, model, prompt, request }) {
    const base = (getEnv('GROQ_BASE_URL') ?? 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
    const data = await httpRequest({
      service: 'groq',
      url: `${base}/chat/completions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      json: { model, temperature: 0.2, messages: openAiChatMessages(request, prompt) },
      as: 'json',
      rq: request.rq,
    });
    return firstTextFromOpenAi(data.json);
  },
};

const huggingface: VisionProvider = {
  name: 'huggingface',
  keyEnv: 'HF_TOKEN',
  modelEnv: 'HF_VISION_MODEL',
  defaultModel: 'Qwen/Qwen2-VL-7B-Instruct',
  async call({ key, model, prompt, request }) {
    const base = (getEnv('HF_VISION_BASE_URL') ?? 'https://api-inference.huggingface.co/models').replace(/\/+$/, '');
    const data = await httpRequest({
      service: 'huggingface',
      url: `${base}/${model}/v1/chat/completions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      json: { model, temperature: 0.2, messages: openAiChatMessages(request, prompt) },
      as: 'json',
      rq: request.rq,
    });
    return firstTextFromOpenAi(data.json);
  },
};

const openrouter: VisionProvider = {
  name: 'openrouter',
  keyEnv: 'OPENROUTER_API_KEY',
  modelEnv: 'OPENROUTER_MODEL',
  defaultModel: 'qwen/qwen2.5-vl-72b-instruct:free',
  async call({ key, model, prompt, request }) {
    const base = (getEnv('OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    const data = await httpRequest({
      service: 'openrouter',
      url: `${base}/chat/completions`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      json: { model, temperature: 0.2, messages: openAiChatMessages(request, prompt) },
      as: 'json',
      rq: request.rq,
    });
    return firstTextFromOpenAi(data.json);
  },
};

/** The chain, in order. Providers without a key are skipped. */
export const VISION_PROVIDERS: readonly VisionProvider[] = [gemini, groq, huggingface, openrouter];

/** Provider names that currently have a key — used by /status-style logs. */
export function configuredVisionProviders(): string[] {
  return VISION_PROVIDERS.filter((provider) => getEnv(provider.keyEnv)).map((provider) => provider.name);
}

// ── prompts ─────────────────────────────────────────────────────────────────

function buildExtractionPrompt(request: VisionRequest): string {
  const lines: string[] = [KITCHEN_SPEC_JSON_GUIDE, ''];
  if (request.styleHint) lines.push(`Style preference chosen by the user: ${request.styleHint}. Reflect it in "style".`, '');
  lines.push(
    request.userText
      ? `User instructions (Persian or English): ${request.userText}`
      : 'User instructions: none — rely on the sketch alone.',
    '',
    'The image is a hand-drawn kitchen sketch with handwritten dimensions. Read the layout, cabinets, appliances and every dimension you can see.',
  );
  return lines.join('\n');
}

function buildRepairPrompt(previous: string, issues: string[]): string {
  return [
    'Your previous response could not be used. Fix it and return ONLY the corrected JSON object.',
    '',
    'Problems found:',
    ...issues.map((issue) => `- ${issue}`),
    '',
    'Your previous response:',
    previous.slice(0, 3000),
    '',
    'Remember: one JSON object, keys exactly as specified, dimensions as numbers, confidence between 0 and 1, no markdown fences, no commentary.',
  ].join('\n');
}

// ── orchestration ───────────────────────────────────────────────────────────

/**
 * Runs the provider chain until a response validates as a KitchenSpec.
 * Throws AppError('not_configured') when no key exists and
 * AppError('no_provider') when every configured provider failed.
 */
export async function analyzeSketch(request: VisionRequest): Promise<VisionResult> {
  const rq = request.rq ?? newRequestId();
  const started = Date.now();
  const providers = VISION_PROVIDERS.filter((provider) => getEnv(provider.keyEnv));

  if (providers.length === 0) {
    log('error', { event: 'vision.not_configured', rq, category: 'not_configured' });
    throw new AppError('not_configured', 'no vision API key is configured', {
      detail: 'set GEMINI_API_KEY, GROQ_API_KEY, HF_TOKEN or OPENROUTER_API_KEY',
    });
  }

  const tuning = httpTuning();
  const failures: string[] = [];
  let attempts = 0;

  for (const provider of providers) {
    const model = getEnv(provider.modelEnv) ?? provider.defaultModel;
    const key = getEnv(provider.keyEnv)!;
    let previousRaw: string | null = null;
    let previousIssues: string[] = [];

    for (let round = 0; round < 2; round++) {
      attempts++;
      const prompt =
        round === 0 || previousRaw === null
          ? buildExtractionPrompt(request)
          : buildRepairPrompt(previousRaw, previousIssues);
      const attemptStarted = Date.now();
      try {
        const raw = await provider.call({ key, model, prompt, request: { ...request, rq } });
        const parsed = parseVisionOutput(raw);
        if (parsed.ok) {
          const spec = normalizeKitchenSpec(parsed.spec);
          const latencyMs = Date.now() - attemptStarted;
          log('info', {
            event: 'vision.ok',
            rq,
            provider: provider.name,
            model,
            attempts,
            latencyMs: Date.now() - started,
            confidence: spec.confidence,
          });
          return { spec, provider: provider.name, model, attempts, latencyMs: Date.now() - started };
        }
        previousRaw = parsed.raw;
        previousIssues = parsed.issues;
        log('warn', {
          event: 'vision.invalid_json',
          rq,
          provider: provider.name,
          model,
          attempt: round + 1,
          latencyMs: Date.now() - attemptStarted,
          msg: parsed.issues.slice(0, 3).join('; '),
        });
        // round 0 → one repair call with these issues; round 1 → next provider.
      } catch (err) {
        const category = err instanceof AppError ? err.category : 'unknown';
        failures.push(`${provider.name}: ${describeError(err)}`);
        log('warn', {
          event: 'vision.provider_failed',
          rq,
          provider: provider.name,
          model,
          category,
          latencyMs: Date.now() - attemptStarted,
          msg: describeError(err),
        });
        break; // hard failure → next provider (no repair possible)
      }
    }
  }

  log('error', {
    event: 'vision.exhausted',
    rq,
    category: 'no_provider',
    attempts,
    latencyMs: Date.now() - started,
    msg: failures.join(' | ').slice(0, 500),
  });
  throw new AppError('no_provider', 'all vision providers failed', { detail: failures.join(' | ') });
}

/** Small helper for flows: decodes nothing, just validates presence. */
export function describeVisionChain(): string {
  return configuredVisionProviders().join(' → ') || '(none configured)';
}

/** Re-exported so callers can type their stored specs without importing zod. */
export type { KitchenSpec };
