// Colours of the 3D view and its 2D overlays, per UI theme. Model colours (materials,
// front/back faces) and the inference marker colours don't change; what's here is what
// sits on the background: the background itself, grid, axes, loose edges, preview ink,
// highlights, the tooltip and the view cube. `view` is the live palette: code reads it
// when drawing, and listeners update three.js materials when it changes.

import type { ResolvedTheme } from '../ui/theme';

export interface ViewPalette {
  /** Background: a flat colour, or a vertical gradient top → bottom. */
  backgroundTop: string;
  backgroundBottom: string;
  gridMajor: string;
  gridMinor: string;
  /** Axis lines in the view (the view cube and inference keep their own red/green/blue). */
  axisX: string;
  axisY: string;
  axisZ: string;
  /** Axis colours of inference lines and markers (overlay) and axis-locked previews. */
  inferX: string;
  inferY: string;
  inferZ: string;
  /** Edges that bound faces (seen against the faces, so dark in both themes). */
  edge: string;
  /** Edges with no face: seen against the background. */
  looseEdge: string;
  guide: string;
  selection: string;
  hover: string;
  /** Tool previews (lines being drawn, rubber bands) and their softer dashed helpers. */
  ink: string;
  inkSoft: string;
  /** Drawn under overlay lines in a dark view so light ink still reads on light faces. */
  inkHalo: string | null;
  markerStroke: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  cubeShadeBase: number;
  cubeShadeRange: number;
  cubeStroke: string;
  cubeLabel: string;
}

/** The original look, unchanged. */
export const LIGHT_VIEW: Readonly<ViewPalette> = {
  backgroundTop: '#f2f3f5',
  backgroundBottom: '#f2f3f5',
  gridMajor: '#b8bcc4',
  gridMinor: '#d6d9de',
  axisX: '#d02020',
  axisY: '#20a020',
  axisZ: '#2040d0',
  inferX: '#d42020',
  inferY: '#1f9d1f',
  inferZ: '#2448d8',
  edge: '#1a1a1a',
  looseEdge: '#1a1a1a',
  guide: '#5a5f66',
  selection: '#2f6fde',
  hover: '#2f9dde',
  ink: '#111111',
  inkSoft: '#555555',
  inkHalo: null,
  markerStroke: 'rgba(0, 0, 0, 0.75)',
  tooltipBg: '#ffffe6',
  tooltipBorder: '#8a8a7a',
  tooltipText: '#222222',
  cubeShadeBase: 196,
  cubeShadeRange: 52,
  cubeStroke: 'rgba(60, 66, 78, 0.9)',
  cubeLabel: '#1f2328',
};

/** A dark slate sky over a darker ground; lines and highlights lifted to stay readable. */
export const DARK_VIEW: Readonly<ViewPalette> = {
  backgroundTop: '#3a3f47',
  backgroundBottom: '#24272d',
  gridMajor: '#646b76',
  gridMinor: '#474c55',
  axisX: '#ff5a52',
  axisY: '#4cc84c',
  axisZ: '#6b8cff',
  inferX: '#ff5a52',
  inferY: '#4cc84c',
  inferZ: '#6b8cff',
  edge: '#1a1a1a',
  looseEdge: '#dfe3e8',
  guide: '#a9b0ba',
  selection: '#5c9aff',
  hover: '#4fc0ff',
  ink: '#f2f4f7',
  inkSoft: '#b9bfc8',
  inkHalo: 'rgba(0, 0, 0, 0.6)',
  markerStroke: 'rgba(0, 0, 0, 0.85)',
  tooltipBg: '#2b2f36',
  tooltipBorder: '#6a717c',
  tooltipText: '#eceef1',
  // A slightly dimmed light cube: stands out on the dark sky, dark labels stay crisp.
  cubeShadeBase: 150,
  cubeShadeRange: 50,
  cubeStroke: 'rgba(18, 20, 24, 0.9)',
  cubeLabel: '#1f2328',
};

export const VIEW_PALETTES: Record<ResolvedTheme, Readonly<ViewPalette>> = { light: LIGHT_VIEW, dark: DARK_VIEW };

/** The current palette (mutated in place by setViewPalette, so it can be read anywhere). */
export const view: ViewPalette = { ...LIGHT_VIEW };

const listeners = new Set<() => void>();

export function setViewPalette(p: Readonly<ViewPalette>): void {
  Object.assign(view, p);
  for (const l of listeners) l();
}

/** Called now and on every palette change. */
export function onViewPalette(listener: () => void): void {
  listeners.add(listener);
  listener();
}

/**
 * Runs `fn` with the light palette (the original look), then restores the current one.
 * Screenshots use it so exported images look the same in either theme.
 */
export function withLightView<T>(fn: () => T): T {
  const saved = { ...view };
  const same = JSON.stringify(saved) === JSON.stringify(LIGHT_VIEW);
  if (!same) setViewPalette(LIGHT_VIEW);
  try {
    return fn();
  } finally {
    if (!same) setViewPalette(saved);
  }
}
