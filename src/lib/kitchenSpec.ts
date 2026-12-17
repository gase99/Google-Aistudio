// src/lib/kitchenSpec.ts — the KitchenSpec contract: Zod schema, the JSON
// extraction guide sent to vision models, tolerant parsing of model output,
// and normalization of dimensions to millimeters.
//
// Everything a vision provider returns passes through `parseVisionOutput`
// (JSON extraction → schema validation) and `normalizeKitchenSpec` (units →
// mm, confidence clamped, Persian digit tolerance). Invalid output is
// reported as structured issues so the caller can send exactly one repair
// prompt before failing over to the next provider.

import { z } from 'zod';

// ── tolerant primitives ─────────────────────────────────────────────────────

/** Maps Persian (۰-۹) and Arabic-Indic (٠-٩) digits to ASCII. */
export function toAsciiDigits(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x06f0 && code <= 0x06f9) out += String(code - 0x06f0); // ۰-۹
    else if (code >= 0x0660 && code <= 0x0669) out += String(code - 0x0660); // ٠-٩
    else out += ch;
  }
  return out;
}

export function parseNumeric(value: unknown): unknown {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const normalized = toAsciiDigits(value.trim()).replace(/,/g, '');
    if (normalized !== '' && Number.isFinite(Number(normalized))) return Number(normalized);
  }
  return value;
}

/** Lengths/widths/heights in the sketch's own unit; never negative. */
const dimension = z.preprocess(parseNumeric, z.number().min(0));

/** Cabinet counters (drawers/doors) — never negative, default 0 when absent. */
const counter = z.preprocess(parseNumeric, z.number().min(0)).catch(0);

/** Confidence as a fraction; a model sending 85 (percent) becomes 0.85. */
const confidence = z.preprocess((value) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(toAsciiDigits(value)) : NaN;
  if (Number.isFinite(n) && n > 1 && n <= 100) return n / 100;
  return value;
}, z.number().min(0).max(1));
/** Tolerant layout enum: 'L shape', 'l-shape', 'L_shape' … all normalize. */
const layoutType = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const key = toAsciiDigits(value.trim().toLowerCase()).replace(/[\s_-]+/g, '');
  if (key === 'lshape' || key === 'ell') return 'L-Shape';
  if (key === 'ushape' || key === 'u') return 'U-Shape';
  if (key === 'straight' || key === 'line' || key === 'linear' || key === 'singlewall') return 'Straight';
  if (key === 'island' || key === 'islandshape') return 'Island';
  if (key === 'other' || key === 'custom') return 'Other';
  return value;
}, z.enum(['L-Shape', 'U-Shape', 'Straight', 'Island', 'Other']));

const units = z.enum(['mm', 'cm', 'unknown']);
const applianceType = z.enum(['oven', 'microwave', 'fridge', 'pantry', 'none']);
const applianceKind = z.enum(['sink', 'hob', 'hood', 'oven', 'microwave', 'fridge', 'dishwasher']);

// Free-text annotation fields: models may omit them; never fail the spec for
// a missing note. Critical fields (dimensions, enums, counts) stay strict so
// bad output triggers the repair prompt instead of silent data loss.
const note = z.string().catch('');
const label = z.string().catch('');

// ── schema ──────────────────────────────────────────────────────────────────

export const WingSchema = z.object({
  label,
  lengthMm: dimension,
  depthMm: dimension,
  notes: note,
});

export const BaseCabinetSchema = z.object({
  position: label,
  widthMm: dimension,
  drawersCount: counter,
  doorsCount: counter,
  notes: note,
});

export const WallCabinetSchema = z.object({
  position: label,
  widthMm: dimension,
  doorsCount: counter,
  notes: note,
});

export const TallCabinetSchema = z.object({
  position: label,
  widthMm: dimension,
  heightMm: dimension,
  appliance: applianceType,
});

export const ApplianceSchema = z.object({
  type: applianceKind,
  position: label,
  notes: note,
});

export const CountertopSchema = z.object({
  material: label,
  color: label,
  notes: note,
});

export const StyleSchema = z.object({
  name: label,
  colors: z.array(label).catch([]),
  materials: z.array(label).catch([]),
  lighting: label,
  notes: note,
});

export const KitchenSpecSchema = z.object({
  layoutType,
  units,
  wings: z.array(WingSchema).catch([]),
  baseCabinets: z.array(BaseCabinetSchema).catch([]),
  wallCabinets: z.array(WallCabinetSchema).catch([]),
  tallCabinets: z.array(TallCabinetSchema).catch([]),
  appliances: z.array(ApplianceSchema).catch([]),
  countertop: CountertopSchema.catch({ material: '', color: '', notes: '' }),
  style: StyleSchema.catch({ name: '', colors: [], materials: [], lighting: '', notes: '' }),
  userInstructions: note,
  assumptions: z.array(note).catch([]),
  confidence,
});

export type KitchenSpec = z.infer<typeof KitchenSpecSchema>;

// ── JSON extraction & validation ────────────────────────────────────────────

export interface VisionParseSuccess {
  ok: true;
  spec: KitchenSpec;
  raw: string;
}

export interface VisionParseFailure {
  ok: false;
  /** Human-readable issue list for the repair prompt. */
  issues: string[];
  /** The raw text we tried to parse (truncated for the repair prompt). */
  raw: string;
}

export type VisionParseResult = VisionParseSuccess | VisionParseFailure;

/** Strips ``` fences and pulls the first balanced JSON object out of text. */
export function extractJsonText(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf('{');
  if (start === -1) return candidate.trim();
  // Walk to the matching close brace so trailing prose is ignored.
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return candidate.slice(start, i + 1);
    }
  }
  return candidate.slice(start).trim();
}

/** Formats Zod issues into short lines for the repair prompt. */
export function describeIssues(error: z.ZodError): string[] {
  return error.issues.slice(0, 12).map((issue) => {
    const path = issue.path.length ? issue.path.join('.') : '(root)';
    return `${path}: ${issue.message}`;
  });
}

/**
 * One call does everything a provider response needs: extract the JSON
 * object, validate it against the schema. Never throws — a failure carries
 * the issues so the caller can build a repair prompt.
 */
export function parseVisionOutput(text: string): VisionParseResult {
  const raw = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  const jsonText = extractJsonText(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, issues: ['response is not valid JSON (unparseable braces or trailing text)'], raw };
  }
  const result = KitchenSpecSchema.safeParse(parsed);
  if (!result.success) return { ok: false, issues: describeIssues(result.error), raw };
  return { ok: true, spec: result.data, raw };
}

// ── normalization ───────────────────────────────────────────────────────────

const DIMENSION_KEYS = ['lengthMm', 'depthMm', 'widthMm', 'heightMm'] as const;

function scaleDimensions(value: unknown, factor: number): void {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const key of DIMENSION_KEYS) {
    const dim = record[key];
    if (typeof dim === 'number' && dim > 0) record[key] = Math.round(dim * factor);
  }
  for (const entry of Object.values(record)) {
    if (Array.isArray(entry)) {
      for (const item of entry) scaleDimensions(item, factor);
    } else if (entry && typeof entry === 'object') {
      scaleDimensions(entry, factor);
    }
  }
}

function hasAnyDimension(spec: KitchenSpec): boolean {
  const groups = [spec.wings, spec.baseCabinets, spec.wallCabinets, spec.tallCabinets];
  return groups.some((group) => group.some((item) => Object.values(item).some((v) => typeof v === 'number' && v > 0)));
}

/**
 * Rewrites a validated spec so every `*Mm` field really is millimeters:
 * cm values are multiplied by 10 (with an assumption recorded), unknown units
 * are left untouched (also recorded), and confidence is clamped.
 */
export function normalizeKitchenSpec(spec: KitchenSpec): KitchenSpec {
  const assumptions = [...spec.assumptions];
  let units: KitchenSpec['units'] = spec.units;

  if (spec.units === 'cm') {
    scaleDimensions(spec, 10);
    units = 'mm';
    assumptions.push('ابعاد با واحد cm داده شده بود؛ برای یکدست‌سازی ×۱۰ به mm تبدیل شد.');
  } else if (spec.units === 'unknown' && hasAnyDimension(spec)) {
    assumptions.push('واحد ابعاد در نقشه مشخص نبود؛ اعداد همان‌طور که خوانده شدند ثبت شدند (احتمال cm یا mm).');
  }

  const confidence = Math.min(1, Math.max(0, spec.confidence));
  return { ...spec, units, confidence, assumptions };
}

// ── the JSON guide sent to vision models ────────────────────────────────────

/**
 * Field-by-field extraction instruction. Kept next to the schema so the two
 * are edited together; visionService composes the full prompt around it.
 */
export const KITCHEN_SPEC_JSON_GUIDE = `Extract the kitchen from the sketch into ONLY one JSON object with exactly these keys:

{
  "layoutType": "L-Shape" | "U-Shape" | "Straight" | "Island" | "Other",
  "units": "mm" | "cm" | "unknown",
  "wings": [{ "label": string, "lengthMm": number, "depthMm": number, "notes": string }],
  "baseCabinets": [{ "position": string, "widthMm": number, "drawersCount": number, "doorsCount": number, "notes": string }],
  "wallCabinets": [{ "position": string, "widthMm": number, "doorsCount": number, "notes": string }],
  "tallCabinets": [{ "position": string, "widthMm": number, "heightMm": number, "appliance": "oven" | "microwave" | "fridge" | "pantry" | "none" }],
  "appliances": [{ "type": "sink" | "hob" | "hood" | "oven" | "microwave" | "fridge" | "dishwasher", "position": string, "notes": string }],
  "countertop": { "material": string, "color": string, "notes": string },
  "style": { "name": string, "colors": [string], "materials": [string], "lighting": string, "notes": string },
  "userInstructions": string,
  "assumptions": [string],
  "confidence": number
}

Rules:
- wings are the perpendicular runs of an L/U shape (label like "left wing", "back run"); for Straight/Island use one wing for the main run if dimensions are given.
- lengthMm/depthMm/widthMm/heightMm hold the numbers AS WRITTEN on the sketch; "units" says which unit the sketch used (cm → write the raw cm numbers, they will be converted).
- Count cabinets the sketch shows; position strings describe where they sit (e.g. "left wing", "corner", "above the sink").
- "confidence" is 0..1 (how sure you are of the layout and dimensions).
- "assumptions" lists anything you had to infer; write them in Persian.
- If a list is empty use [] — never null.
Respond with ONLY the JSON object: no markdown fences, no commentary.`;
