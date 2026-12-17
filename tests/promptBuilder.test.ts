// Prompt builder: 3D positive/negative prompts, 2D elevation prompt, and the
// Persian user-facing summary (labels, digits, escaping).

import { describe, expect, it } from 'vitest';
import {
  build2DElevationPrompt,
  build3DPositivePrompt,
  buildNegativePrompt,
  buildPersianSummary,
  buildRenderCaption,
} from '../src/lib/promptBuilder.js';
import { normalizeKitchenSpec, parseVisionOutput } from '../src/lib/kitchenSpec.js';

const specObject = {
  layoutType: 'L-Shape',
  units: 'mm',
  wings: [
    { label: 'left wing', lengthMm: 3600, depthMm: 600, notes: '' },
    { label: 'back run', lengthMm: 2400, depthMm: 600, notes: '' },
  ],
  baseCabinets: [
    { position: 'left wing', widthMm: 600, drawersCount: 3, doorsCount: 0, notes: '' },
    { position: 'corner', widthMm: 900, drawersCount: 0, doorsCount: 2, notes: '' },
  ],
  wallCabinets: [{ position: 'above sink', widthMm: 600, doorsCount: 2, notes: '' }],
  tallCabinets: [{ position: 'right end', widthMm: 600, heightMm: 2200, appliance: 'oven' }],
  appliances: [
    { type: 'sink', position: 'left wing', notes: '' },
    { type: 'hob', position: 'corner', notes: '' },
    { type: 'hood', position: 'above hob', notes: '' },
    { type: 'fridge', position: 'right end', notes: '' },
    { type: 'dishwasher', position: 'left wing', notes: '' },
  ],
  countertop: { material: 'quartz', color: 'white', notes: '' },
  style: { name: 'مدرن خاکستری تیره', colors: ['gray'], materials: ['matte'], lighting: 'led', notes: '' },
  userInstructions: 'dark modern',
  assumptions: ['fridge position inferred'],
  confidence: 0.85,
};

function spec() {
  const parsed = parseVisionOutput(JSON.stringify(specObject));
  if (!parsed.ok) throw new Error('fixture must parse');
  return normalizeKitchenSpec(parsed.spec);
}

describe('build3DPositivePrompt', () => {
  it('states the L-shape geometry with both wing lengths', () => {
    const prompt = build3DPositivePrompt(spec(), { seed: 1 });
    expect(prompt).toContain('L-shaped kitchen');
    expect(prompt).toContain('3600 mm long');
    expect(prompt).toContain('2400 mm long');
    expect(prompt).toContain('corner cabinet');
  });

  it('mentions every cabinet group and appliance', () => {
    const prompt = build3DPositivePrompt(spec(), { seed: 2 });
    expect(prompt).toContain('2 base cabinets');
    expect(prompt).toContain('3 drawers');
    expect(prompt).toContain('wall cabinets');
    expect(prompt).toContain('tall cabinet tower');
    expect(prompt).toContain('oven');
    expect(prompt).toContain('stainless steel sink');
    expect(prompt).toContain('cooktop hob');
    expect(prompt).toContain('range hood');
    expect(prompt).toContain('refrigerator');
    expect(prompt).toContain('dishwasher');
    expect(prompt).toContain('quartz');
  });

  it('carries style and quality tail', () => {
    const prompt = build3DPositivePrompt(spec(), { seed: 3 });
    expect(prompt).toContain('dark gray matte lacquer cabinets');
    expect(prompt).toContain('Photorealistic architectural visualization');
    expect(prompt).toContain('8k');
  });

  it('honours a keyboard style hint over the spec style', () => {
    const prompt = build3DPositivePrompt(spec(), { seed: 1, styleHint: 'wood-light' });
    expect(prompt).toContain('light oak wood cabinets');
  });

  it('varies wording between seeds without touching layout', () => {
    const a = build3DPositivePrompt(spec(), { seed: 0 });
    const b = build3DPositivePrompt(spec(), { seed: 1 });
    expect(a).not.toBe(b);
    expect(a).toContain('L-shaped kitchen');
    expect(b).toContain('L-shaped kitchen');
  });
});

describe('buildNegativePrompt', () => {
  it('blocks layout and quality failure modes', () => {
    const negative = buildNegativePrompt();
    for (const term of [
      'deformed cabinets',
      'wrong layout',
      'extra appliances',
      'missing appliances',
      'distorted perspective',
      'watermark',
      'low quality',
    ]) {
      expect(negative).toContain(term);
    }
  });
});

describe('build2DElevationPrompt', () => {
  it('is orthographic, black-and-white and dimensioned in mm', () => {
    const prompt = build2DElevationPrompt(spec());
    expect(prompt).toContain('orthographic');
    expect(prompt).toContain('white background');
    expect(prompt).toContain('millimeters');
    expect(prompt).toContain('3600 mm');
    expect(prompt).toContain('no perspective distortion');
    expect(prompt).toContain('L شکل');
  });
});

describe('buildPersianSummary', () => {
  it('reports layout, dimensions, cabinets, appliances and confidence in Persian digits', () => {
    const summary = buildPersianSummary(spec(), { generated3D: true, visionProvider: 'gemini' });
    expect(summary).toContain('L شکل');
    expect(summary).toContain('۳۶۰۰ میلی‌متر');
    expect(summary).toContain('سینک');
    expect(summary).toContain('ماشین ظرفشویی');
    expect(summary).toContain('۸۵٪');
    expect(summary).toContain('فرضیات');
    expect(summary).toContain('ارسال شد');
    expect(summary).toContain('gemini');
  });

  it('adds the reconstructed-layout note when the render was text-only', () => {
    const summary = buildPersianSummary(spec(), { generated3D: true, layoutReconstructed: true });
    expect(summary).toContain('بازسازی شد');
  });

  it('escapes HTML in model-provided text', () => {
    const dirty = spec();
    dirty.style.name = 'modern <script>alert(1)</script>';
    const summary = buildPersianSummary(dirty, { generated3D: false });
    expect(summary).not.toContain('<script>');
    expect(summary).toContain('&lt;script&gt;');
  });

  it('shows a failure note when the render did not succeed', () => {
    const summary = buildPersianSummary(spec(), { generated3D: false, note: 'تولید تصویر ناموفق بود' });
    expect(summary).toContain('تولید تصویر ناموفق بود');
  });
});

describe('buildRenderCaption', () => {
  it('labels purpose and layout', () => {
    expect(buildRenderCaption(spec(), { provider: 'pollinations' })).toContain('L شکل');
    expect(buildRenderCaption(spec(), { purpose: 'elevation' })).toContain('۲بعدی');
  });
});
