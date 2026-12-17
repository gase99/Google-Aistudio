// Schema validation: extraction from model text, Zod validation, cm→mm
// normalization, Persian-digit tolerance and confidence handling.

import { describe, expect, it } from 'vitest';
import {
  extractJsonText,
  normalizeKitchenSpec,
  parseVisionOutput,
  toAsciiDigits,
} from '../src/lib/kitchenSpec.js';

const validSpecObject = {
  layoutType: 'L-Shape',
  units: 'mm',
  wings: [{ label: 'left wing', lengthMm: 3600, depthMm: 600, notes: 'sink side' }],
  baseCabinets: [
    { position: 'left wing', widthMm: 600, drawersCount: 2, doorsCount: 1, notes: '' },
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
  style: { name: 'modern', colors: ['gray'], materials: ['matte lacquer'], lighting: 'led strips', notes: '' },
  userInstructions: 'L shape with dark cabinets',
  assumptions: ['fridge position inferred'],
  confidence: 0.85,
};

describe('toAsciiDigits', () => {
  it('maps Persian and Arabic-Indic digits to ASCII', () => {
    expect(toAsciiDigits('۳۶۰۰')).toBe('3600');
    expect(toAsciiDigits('٤٥')).toBe('45');
    expect(toAsciiDigits('ab۱2')).toBe('ab12');
  });
});

describe('extractJsonText', () => {
  it('pulls the object out of a fenced block with prose around it', () => {
    const text = 'Here you go:\n```json\n{"a": 1}\n```\nDone!';
    expect(extractJsonText(text)).toBe('{"a": 1}');
  });

  it('finds the first balanced object in bare prose', () => {
    const text = 'Sure! {"x": {"y": 2}} hope that helps';
    expect(extractJsonText(text)).toBe('{"x": {"y": 2}}');
  });

  it('ignores braces inside strings', () => {
    const text = '{"note": "a } brace", "n": 1}';
    expect(extractJsonText(text)).toBe('{"note": "a } brace", "n": 1}');
  });
});

describe('parseVisionOutput', () => {
  it('accepts a complete valid spec', () => {
    const result = parseVisionOutput(JSON.stringify(validSpecObject));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.layoutType).toBe('L-Shape');
      expect(result.spec.wings[0].lengthMm).toBe(3600);
      expect(result.spec.confidence).toBeCloseTo(0.85);
    }
  });

  it('rejects non-JSON with a structured issue list', () => {
    const result = parseVisionOutput('I could not read the sketch, sorry.');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues[0]).toContain('not valid JSON');
    }
  });

  it('rejects a spec missing required fields and names them', () => {
    const result = parseVisionOutput(JSON.stringify({ units: 'mm' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.join(' ')).toContain('layoutType');
    }
  });

  it('rejects an invalid enum value', () => {
    const result = parseVisionOutput(JSON.stringify({ ...validSpecObject, layoutType: 'spiral' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join(' ')).toContain('layoutType');
  });

  it('normalizes layout variants (L shape → L-Shape)', () => {
    const result = parseVisionOutput(JSON.stringify({ ...validSpecObject, layoutType: 'L shape' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.layoutType).toBe('L-Shape');
  });

  it('coerces numeric strings and Persian digits', () => {
    const spec = {
      ...validSpecObject,
      wings: [{ label: 'left', lengthMm: '۳۶۰۰', depthMm: '600', notes: '' }],
    };
    const result = parseVisionOutput(JSON.stringify(spec));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.spec.wings[0].lengthMm).toBe(3600);
      expect(result.spec.wings[0].depthMm).toBe(600);
    }
  });

  it('turns a percent confidence into a fraction', () => {
    const result = parseVisionOutput(JSON.stringify({ ...validSpecObject, confidence: 85 }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.confidence).toBeCloseTo(0.85);
  });

  it('tolerates missing annotation fields (notes, userInstructions)', () => {
    const result = parseVisionOutput(
      JSON.stringify({
        ...validSpecObject,
        userInstructions: undefined,
        countertop: { material: 'granite', color: 'black' },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.countertop.material).toBe('granite');
  });
});

describe('normalizeKitchenSpec', () => {
  it('converts cm to mm (×10) and records a Persian assumption', () => {
    const result = parseVisionOutput(JSON.stringify({ ...validSpecObject, units: 'cm' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spec = normalizeKitchenSpec(result.spec);
    expect(spec.units).toBe('mm');
    expect(spec.wings[0].lengthMm).toBe(36000);
    expect(spec.baseCabinets[0].widthMm).toBe(6000);
    expect(spec.tallCabinets[0].heightMm).toBe(22000);
    expect(spec.assumptions.some((a) => a.includes('cm'))).toBe(true);
  });

  it('keeps mm values untouched and adds no assumption', () => {
    const result = parseVisionOutput(JSON.stringify(validSpecObject));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spec = normalizeKitchenSpec(result.spec);
    expect(spec.wings[0].lengthMm).toBe(3600);
    expect(spec.assumptions).toEqual(['fridge position inferred']);
  });

  it('flags unknown units when dimensions exist', () => {
    const result = parseVisionOutput(JSON.stringify({ ...validSpecObject, units: 'unknown' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spec = normalizeKitchenSpec(result.spec);
    expect(spec.units).toBe('unknown');
    expect(spec.assumptions.some((a) => a.includes('مشخص نبود'))).toBe(true);
  });

  it('clamps confidence into 0..1', () => {
    const result = parseVisionOutput(JSON.stringify(validSpecObject));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spec = normalizeKitchenSpec({ ...result.spec, confidence: 1.4 });
    expect(spec.confidence).toBe(1);
  });
});
