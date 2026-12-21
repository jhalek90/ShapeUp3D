// Colours (materials) for faces, groups and components. See docs/3mf-colours.md.
//
// A material is a palette colour in a finish: "red" is matte red, "red:satin" satin red.
// Faces and instances store that id string; no material (null) means the default
// look (SketchUp's white front / blue-grey back). Files store ids, not colours, so
// tweaking a palette colour later doesn't corrupt saved models; an id the palette
// doesn't know falls back to the default (with a warning when a file is opened).
//
// Which material a face shows (its *effective* material), as in SketchUp:
// - a face's own material wins;
// - else the material of the innermost painted group/component instance it sits in;
// - else the default.
// Components share their definition's face materials (painting a face inside a
// component paints every copy); painting a component from outside sets the
// instance's material, so copies can differ, and only fills its unpainted faces.

export type Finish = 'matte' | 'satin';
export const FINISHES: readonly Finish[] = ['matte', 'satin'];

export interface PaletteColour {
  /** Stable id stored in files (lower-case, hyphenated). */
  id: string;
  name: string;
  /** sRGB, "#rrggbb". */
  hex: string;
}

export interface Material {
  /** "red" (matte) or "red:satin". */
  id: string;
  /** "Red" or "Red (satin)". */
  name: string;
  /** sRGB, "#rrggbb". */
  colour: string;
  finish: Finish;
  colourId: string;
}

/** 32 colours, roughly a filament shelf: neutrals, then the colour wheel, then earth and metal tones. */
export const PALETTE: readonly PaletteColour[] = [
  { id: 'white', name: 'White', hex: '#ffffff' },
  { id: 'light-grey', name: 'Light Grey', hex: '#c4c6c8' },
  { id: 'grey', name: 'Grey', hex: '#8a8d90' },
  { id: 'dark-grey', name: 'Dark Grey', hex: '#4a4c4f' },
  { id: 'black', name: 'Black', hex: '#1c1c1e' },
  { id: 'red', name: 'Red', hex: '#d32f2f' },
  { id: 'dark-red', name: 'Dark Red', hex: '#8b1a1a' },
  { id: 'orange', name: 'Orange', hex: '#f57c00' },
  { id: 'yellow', name: 'Yellow', hex: '#fdd835' },
  { id: 'light-green', name: 'Light Green', hex: '#9ccc65' },
  { id: 'green', name: 'Green', hex: '#43a047' },
  { id: 'dark-green', name: 'Dark Green', hex: '#1b5e20' },
  { id: 'olive', name: 'Olive', hex: '#7a7f2a' },
  { id: 'mint', name: 'Mint', hex: '#a5e3c8' },
  { id: 'teal', name: 'Teal', hex: '#00897b' },
  { id: 'cyan', name: 'Cyan', hex: '#26c6da' },
  { id: 'sky-blue', name: 'Sky Blue', hex: '#64b5f6' },
  { id: 'blue', name: 'Blue', hex: '#1e63c8' },
  { id: 'navy', name: 'Navy', hex: '#1a2a5e' },
  { id: 'lavender', name: 'Lavender', hex: '#b39ddb' },
  { id: 'purple', name: 'Purple', hex: '#7b3fa0' },
  { id: 'magenta', name: 'Magenta', hex: '#d81b8c' },
  { id: 'pink', name: 'Pink', hex: '#f48fb1' },
  { id: 'peach', name: 'Peach', hex: '#ffb38a' },
  { id: 'natural', name: 'Natural', hex: '#ede6d6' },
  { id: 'beige', name: 'Beige', hex: '#d9c8a0' },
  { id: 'tan', name: 'Tan', hex: '#c09a6b' },
  { id: 'brown', name: 'Brown', hex: '#6d4c41' },
  { id: 'gold', name: 'Gold', hex: '#d4a017' },
  { id: 'bronze', name: 'Bronze', hex: '#a0703a' },
  { id: 'copper', name: 'Copper', hex: '#b5653a' },
  { id: 'silver', name: 'Silver', hex: '#aeb4bb' },
];

const BY_ID = new Map(PALETTE.map((c) => [c.id, c]));

/** The material id for a palette colour in a finish ("red", "red:satin"). */
export function materialId(colourId: string, finish: Finish = 'matte'): string {
  return finish === 'matte' ? colourId : `${colourId}:${finish}`;
}

/** The material for an id, or null for no material or an id the palette doesn't know. */
export function getMaterial(id: string | null | undefined): Material | null {
  if (!id) return null;
  const [colourId = '', finish = 'matte'] = id.split(':');
  const colour = BY_ID.get(colourId);
  if (!colour || !FINISHES.includes(finish as Finish)) return null;
  return {
    id: materialId(colour.id, finish as Finish),
    name: finish === 'matte' ? colour.name : `${colour.name} (${finish})`,
    colour: colour.hex,
    finish: finish as Finish,
    colourId: colour.id,
  };
}

export function isKnownMaterial(id: string): boolean {
  return getMaterial(id) !== null;
}

/** Every material: each palette colour, matte then satin (64). */
export function allMaterials(): Material[] {
  return FINISHES.flatMap((f) => PALETTE.map((c) => getMaterial(materialId(c.id, f))!));
}

/**
 * A palette colour by id or name, forgiving about case, spaces and hyphens
 * ("Light Grey", "light-grey", "lightgrey", "light gray").
 */
export function findColour(text: string): PaletteColour | undefined {
  const key = (s: string) => s.toLowerCase().replace(/gray/g, 'grey').replace(/[\s_-]+/g, '');
  const k = key(text);
  return PALETTE.find((c) => key(c.id) === k || key(c.name) === k);
}

/**
 * A material from loose input: an id ("red:satin"), a colour name or id plus an
 * optional finish. Returns null for "default"/"none"/"clear" (no material),
 * undefined if the colour is unknown.
 */
export function parseMaterial(text: string, finish?: Finish): string | null | undefined {
  const t = text.trim();
  if (/^(default|none|clear|no colou?r)$/i.test(t)) return null;
  const [name = '', suffix] = t.split(':');
  const colour = findColour(name);
  if (!colour) return undefined;
  const f = finish ?? (suffix && FINISHES.includes(suffix as Finish) ? (suffix as Finish) : 'matte');
  return materialId(colour.id, f);
}

/** sRGB hex → 0xrrggbb. */
export function hexToInt(hex: string): number {
  return parseInt(hex.slice(1), 16);
}
