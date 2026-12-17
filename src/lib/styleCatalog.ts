// src/lib/styleCatalog.ts — the five inline-keyboard styles. Each entry
// carries the Persian user-facing name (also written into spec.style.name),
// English material terms for the render prompt, and an `englishHint` used
// when a prompt needs a one-shot style description.

export interface StyleDefinition {
  id: string;
  /** Persian label for the keyboard and spec.style.name. */
  name: string;
  colors: string[];
  materials: string[];
  lighting: string;
  /** Compact English description for image prompts. */
  englishHint: string;
}

export const STYLE_CATALOG: readonly StyleDefinition[] = [
  {
    id: 'modern-gray',
    name: 'مدرن خاکستری تیره',
    colors: ['anthracite gray', 'charcoal', 'warm white'],
    materials: ['matte lacquer', 'quartz worktop', 'brushed steel'],
    lighting: 'warm concealed LED strips under wall cabinets',
    englishHint:
      'dark gray matte lacquer cabinets, anthracite and warm white palette, quartz worktop, handleless modern fronts',
  },
  {
    id: 'wood-light',
    name: 'چوبی روشن',
    colors: ['light oak', 'cream', 'soft beige'],
    materials: ['light oak veneer', 'honed granite', 'warm wood grain'],
    lighting: 'soft warm pendant lights over the counter',
    englishHint:
      'light oak wood cabinets with visible grain, cream and beige palette, natural stone worktop, Scandinavian warmth',
  },
  {
    id: 'minimal-white',
    name: 'مینیمال سفید',
    colors: ['pure white', 'light gray', 'chrome'],
    materials: ['gloss white lacquer', 'white marble', 'chrome handles'],
    lighting: 'bright even recessed ceiling light',
    englishHint:
      'minimal handleless white cabinets, white marble worktop, seamless clean surfaces, bright airy minimalism',
  },
  {
    id: 'industrial',
    name: 'صنعتی',
    colors: ['matte black', 'reclaimed wood', 'concrete gray'],
    materials: ['black steel', 'reclaimed wood', 'concrete-look worktop'],
    lighting: 'exposed filament bulbs and black track lights',
    englishHint:
      'industrial kitchen with black steel framed cabinets, reclaimed wood shelves, concrete-look worktop, exposed bulbs',
  },
];

/** The keyboard default when the user never picked a style. */
export const DEFAULT_STYLE_ID = 'modern-gray';

/** Looks a style up by id or by its Persian name. */
export function findStyle(idOrName: string): StyleDefinition | null {
  const key = idOrName.trim();
  return STYLE_CATALOG.find((style) => style.id === key || style.name === key) ?? null;
}

export function defaultStyle(): StyleDefinition {
  return STYLE_CATALOG.find((style) => style.id === DEFAULT_STYLE_ID) ?? STYLE_CATALOG[0];
}

/**
 * Picks one entry of `options` deterministically from a seed — used to vary
 * lighting/angle wording between renders without touching layout semantics.
 */
export function pickBySeed<T>(options: readonly T[], seed: number): T {
  const index = Math.abs(Math.floor(seed)) % options.length;
  return options[index];
}
