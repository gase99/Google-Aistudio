// src/lib/promptBuilder.ts — turns a KitchenSpec into the four texts the bot
// needs: the positive 3D render prompt, the negative prompt, the 2D
// technical elevation prompt, and the user-facing Persian summary.
//
// The 3D prompt states the exact layout geometry (wing lengths, corner
// cabinet, every cabinet group and appliance) so text-to-image providers can
// reconstruct the sketch's semantics, while image-to-image providers get the
// same prompt plus the original sketch as guidance.

import type { KitchenSpec } from './kitchenSpec.js';
import {
  APPLIANCE_LABELS,
  LAYOUT_LABELS,
  TALL_APPLIANCE_LABELS,
  escapeHtml,
  formatMm,
  toPersianDigits,
} from './persianMessages.js';
import { defaultStyle, findStyle, pickBySeed, type StyleDefinition } from './styleCatalog.js';

export interface PromptOptions {
  /** Style id/name chosen on the keyboard; overrides spec.style.name. */
  styleHint?: string | null;
  /** Seed for deterministic wording variation between renders. */
  seed?: number;
}

// ── shared pieces ───────────────────────────────────────────────────────────

const APPLIANCE_EN: Record<string, string> = {
  sink: 'stainless steel sink',
  hob: 'cooktop hob',
  hood: 'range hood',
  oven: 'built-in oven',
  microwave: 'microwave',
  fridge: 'refrigerator',
  dishwasher: 'dishwasher',
};

const TALL_EN: Record<string, string> = {
  oven: 'oven',
  microwave: 'microwave',
  fridge: 'refrigerator',
  pantry: 'pantry cupboard',
  none: 'storage',
};

function resolveStyle(spec: KitchenSpec, options: PromptOptions): StyleDefinition | null {
  if (options.styleHint) {
    const byHint = findStyle(options.styleHint);
    if (byHint) return byHint;
  }
  return findStyle(spec.style.name);
}

function wingsSentence(spec: KitchenSpec): string {
  if (spec.wings.length === 0) return '';
  const parts = spec.wings.map(
    (wing) => `${wing.label} run ${Math.round(wing.lengthMm)} mm long and ${Math.round(wing.depthMm)} mm deep`,
  );
  return `, with ${parts.join(', ')}`;
}

function layoutSentence(spec: KitchenSpec): string {
  switch (spec.layoutType) {
    case 'L-Shape':
      return `L-shaped kitchen layout: two perpendicular cabinet runs meeting in a corner cabinet${wingsSentence(spec)}`;
    case 'U-Shape':
      return `U-shaped kitchen layout: three cabinet runs forming a U around the cook${wingsSentence(spec)}`;
    case 'Straight':
      return `single straight-line kitchen along one wall${wingsSentence(spec)}`;
    case 'Island':
      return `kitchen with a straight cabinet run and a freestanding island in the middle${wingsSentence(spec)}`;
    default:
      return `custom kitchen layout${wingsSentence(spec)}`;
  }
}

function baseCabinetsSentence(spec: KitchenSpec): string {
  if (spec.baseCabinets.length === 0) return 'base cabinets follow the drawn run';
  const drawers = spec.baseCabinets.reduce((sum, cab) => sum + cab.drawersCount, 0);
  const doors = spec.baseCabinets.reduce((sum, cab) => sum + cab.doorsCount, 0);
  const positions = spec.baseCabinets
    .map((cab) => `${Math.round(cab.widthMm)} mm at ${cab.position || 'the run'}`)
    .join(', ');
  return `${spec.baseCabinets.length} base cabinets (${drawers} drawers, ${doors} doors) sized ${positions}`;
}

function wallCabinetsSentence(spec: KitchenSpec): string {
  if (spec.wallCabinets.length === 0) return 'a few wall cabinets above the counter';
  const doors = spec.wallCabinets.reduce((sum, cab) => sum + cab.doorsCount, 0);
  const positions = spec.wallCabinets
    .map((cab) => `${Math.round(cab.widthMm)} mm at ${cab.position || 'the wall'}`)
    .join(', ');
  return `${spec.wallCabinets.length} wall cabinets (${doors} doors) sized ${positions}`;
}

function tallCabinetsSentence(spec: KitchenSpec): string {
  if (spec.tallCabinets.length === 0) return '';
  const towers = spec.tallCabinets.map(
    (cab) =>
      `tall cabinet tower at ${cab.position || 'the end'}, ${Math.round(cab.widthMm)} mm wide and ${Math.round(cab.heightMm)} mm high, housing the ${TALL_EN[cab.appliance] ?? cab.appliance}`,
  );
  return `${towers.join('; ')}`;
}

function appliancesSentence(spec: KitchenSpec): string {
  if (spec.appliances.length === 0) return '';
  const items = spec.appliances.map((item) => {
    const label = APPLIANCE_EN[item.type] ?? item.type;
    return item.position ? `${label} at ${item.position}` : label;
  });
  return `appliances: ${items.join('; ')}`;
}

function styleClause(spec: KitchenSpec, options: PromptOptions): string {
  const style = resolveStyle(spec, options);
  if (style) return style.englishHint;
  const colors = spec.style.colors.filter(Boolean).join(', ');
  const materials = spec.style.materials.filter(Boolean).join(', ');
  const bits = [spec.style.name, colors && `colors: ${colors}`, materials && `materials: ${materials}`, spec.style.lighting && `lighting: ${spec.style.lighting}`]
    .filter(Boolean);
  return bits.length ? bits.join('; ') : 'modern neutral kitchen style';
}

// ── 3D render prompt ────────────────────────────────────────────────────────

export function build3DPositivePrompt(spec: KitchenSpec, options: PromptOptions = {}): string {
  const seed = options.seed ?? 0;
  const lightMood = pickBySeed(
    ['soft warm morning daylight', 'clean diffused studio light', 'warm evening ambient glow'],
    seed,
  );
  const camera = pickBySeed(
    [
      'three-quarter perspective view matching the hand-drawn reference sketch',
      'eye-level perspective from the open side of the kitchen, as sketched',
      'slightly elevated perspective following the sketch angle',
    ],
    seed,
  );

  const parts: string[] = [
    'Photorealistic architectural visualization of a kitchen interior, 8k, ultra detailed, physically based rendering.',
    layoutSentence(spec) + '.',
    `Base cabinets: ${baseCabinetsSentence(spec)}.`,
    `Wall cabinets: ${wallCabinetsSentence(spec)}.`,
  ];

  const tall = tallCabinetsSentence(spec);
  if (tall) parts.push(`Tall storage: ${tall}.`);

  const appliances = appliancesSentence(spec);
  if (appliances) parts.push(`Kitchen ${appliances}.`);

  parts.push(`Countertop: ${spec.countertop.material || 'stone'} worktop in ${spec.countertop.color || 'light neutral'}${spec.countertop.notes ? ` (${spec.countertop.notes})` : ''}.`);
  parts.push(`Style: ${styleClause(spec, options)}.`);
  parts.push(`Camera: ${camera}.`);
  parts.push(
    `${lightMood}, realistic matte cabinet finish, marble or quartz surfaces, realistic stainless appliances, soft shadows, sharp focus, architectural interior photography, no text, no watermark.`,
  );

  if (spec.userInstructions) parts.push(`Additional user request to honour: ${spec.userInstructions}.`);
  return parts.join(' ');
}

export function buildNegativePrompt(): string {
  return [
    'deformed cabinets',
    'wrong layout',
    'extra appliances',
    'missing appliances',
    'distorted perspective',
    'blurry',
    'low quality',
    'text artifacts',
    'watermark',
    'logo',
    'cartoon',
    'hand-drawn sketch lines',
    'oversaturated colors',
  ].join(', ');
}

// ── 2D technical elevation prompt ───────────────────────────────────────────

export function build2DElevationPrompt(spec: KitchenSpec): string {
  const widths = [
    ...spec.baseCabinets.map((cab) => Math.round(cab.widthMm)),
    ...spec.wallCabinets.map((cab) => Math.round(cab.widthMm)),
    ...spec.wings.map((wing) => Math.round(wing.lengthMm)),
  ].filter((n) => n > 0);
  const heights = [
    ...spec.tallCabinets.map((cab) => Math.round(cab.heightMm)),
    2400,
  ];
  const dims = widths.slice(0, 6).map((w) => `${w} mm`);
  const layout = LAYOUT_LABELS[spec.layoutType] ?? spec.layoutType;

  const parts = [
    'Clean 2D technical elevation drawing of the kitchen, front orthographic view, strict black and white CAD style.',
    'Crisp thin black lines on a pure white background, no perspective distortion, no shading, no color, engineering blueprint aesthetic.',
    `Shows the ${spec.layoutType} kitchen (${layout}) with cabinet fronts, door and drawer divisions, and the tall cabinet tower${spec.tallCabinets.length ? ` at ${spec.tallCabinets[0].position}` : ''}.`,
    'Symbols for sink, cooktop hob, range hood, dishwasher, oven and refrigerator placed where the plan puts them.',
    `Dimension lines with arrowheads and labels in millimeters: ${dims.length ? dims.join(', ') : 'cabinet widths and overall run length'}; overall heights around ${Math.max(...heights)} mm, counter height 900 mm, wall cabinet bottom at 1500 mm.`,
    'Horizontal floor line, wall line above, labels for each cabinet group, scale note, no text watermarks.',
  ];
  return parts.join(' ');
}

// ── Persian summary ─────────────────────────────────────────────────────────

export interface SummaryMeta {
  generated3D: boolean;
  visionProvider?: string;
  imageProvider?: string;
  /** True when the render came from text alone (no pixel guidance). */
  layoutReconstructed?: boolean;
  /** Short extra note (e.g. render failed but spec is saved). */
  note?: string;
}

function dimensionPairs(spec: KitchenSpec): string {
  if (spec.wings.length === 0) return 'در نقشه ثبت نشده';
  return spec.wings
    .map((wing) => `${escapeHtml(wing.label || 'بال')}: ${formatMm(wing.lengthMm)}×${formatMm(wing.depthMm)}`)
    .join('، ');
}

function cabinetCounts(spec: KitchenSpec): string {
  const base = spec.baseCabinets.length;
  const wall = spec.wallCabinets.length;
  const drawers = spec.baseCabinets.reduce((sum, cab) => sum + cab.drawersCount, 0);
  const doors =
    spec.baseCabinets.reduce((sum, cab) => sum + cab.doorsCount, 0) +
    spec.wallCabinets.reduce((sum, cab) => sum + cab.doorsCount, 0);
  if (base === 0 && wall === 0) return 'در نقشه مشخص نشد';
  return `پایین: ${toPersianDigits(base)} (${toPersianDigits(drawers)} کشو / ${toPersianDigits(doors)} در) — دیواری: ${toPersianDigits(wall)}`;
}

function tallLine(spec: KitchenSpec): string | null {
  if (spec.tallCabinets.length === 0) return null;
  const towers = spec.tallCabinets
    .map(
      (cab) =>
        `${escapeHtml(cab.position || '—')} (${formatMm(cab.widthMm)} عرض، ${formatMm(cab.heightMm)} ارتفاع، ${TALL_APPLIANCE_LABELS[cab.appliance] ?? cab.appliance})`,
    )
    .join('؛ ');
  return towers;
}

/**
 * The concise Persian summary sent under every render: extracted layout,
 * dimensions, cabinets, appliances, style, assumptions, confidence and what
 * was generated (with provider names and the reconstructed-layout note).
 */
export function buildPersianSummary(spec: KitchenSpec, meta: SummaryMeta): string {
  const lines: string[] = [];
  lines.push('📋 <b>خلاصه تحلیل نقشه آشپزخانه</b>', '');
  lines.push(`🔹 <b>نوع چیدمان:</b> ${LAYOUT_LABELS[spec.layoutType] ?? spec.layoutType}`);
  lines.push(`🔹 <b>ابعاد بال‌ها:</b> ${dimensionPairs(spec)}`);
  lines.push(`🔹 <b>کابینت‌ها:</b> ${cabinetCounts(spec)}`);

  const tall = tallLine(spec);
  if (tall) lines.push(`🔹 <b>کابینت بلند:</b> ${tall}`);

  if (spec.appliances.length > 0) {
    const items = spec.appliances.map((item) => APPLIANCE_LABELS[item.type] ?? item.type);
    lines.push(`🔹 <b>تجهیزات:</b> ${items.join('، ')}`);
  }

  const counter = [spec.countertop.material, spec.countertop.color].filter(Boolean).join(' — ');
  if (counter) lines.push(`🔹 <b>صفحه کور:</b> ${escapeHtml(counter)}`);

  const styleName = spec.style.name.trim();
  if (styleName) lines.push(`🔹 <b>سبک:</b> ${escapeHtml(styleName)}`);

  const unitsLabel = spec.units === 'mm' ? 'میلی‌متر' : spec.units === 'cm' ? 'سانتی‌متر' : 'نامشخص';
  lines.push(`🔹 <b>واحد ابعاد:</b> ${unitsLabel}`);
  lines.push(`🔹 <b>اطمینان تحلیل:</b> ${toPersianDigits(Math.round(spec.confidence * 100))}٪`);

  if (spec.assumptions.length > 0) {
    lines.push('', '⚠️ <b>فرضیات:</b>');
    for (const assumption of spec.assumptions.slice(0, 6)) {
      lines.push(`• ${escapeHtml(assumption)}`);
    }
  }

  lines.push('');
  if (meta.generated3D) {
    const vision = meta.visionProvider ? ` (تحلیل: ${escapeHtml(meta.visionProvider)})` : '';
    lines.push(`✅ رندر سه‌بعدی ارسال شد${vision}.`);
  }
  if (meta.layoutReconstructed) {
    lines.push('ℹ️ چیدمان از روی توصیف متنی استخراج‌شده بازسازی شد؛ برای حفظ دقیق‌تر هندسه، دکمه «🔄 تولید مجدد» را بزنید.');
  }
  if (meta.note) lines.push(escapeHtml(meta.note));

  return lines.join('\n');
}

/** Short caption attached to the render photo itself. */
export function buildRenderCaption(spec: KitchenSpec, meta: { provider?: string; purpose?: '3d' | 'elevation' } = {}): string {
  const layout = LAYOUT_LABELS[spec.layoutType] ?? spec.layoutType;
  const title = meta.purpose === 'elevation' ? '📐 نقشه فنی ۲بعدی' : '🍽 رندر سه‌بعدی آشپزخانه';
  const provider = meta.provider ? ` — ${meta.provider}` : '';
  return `${title} • ${layout}${provider}`;
}
