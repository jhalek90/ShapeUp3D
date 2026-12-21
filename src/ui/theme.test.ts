import { describe, expect, it } from 'vitest';
// @ts-expect-error -- Node built-in; the app's tsconfig has no Node types (and Vitest stubs CSS imports).
import { readFileSync } from 'node:fs';
import { DARK_VIEW, LIGHT_VIEW, view, withLightView, setViewPalette, type ViewPalette } from '../viewport/viewTheme';
import {
  DEFAULT_THEME,
  loadThemeChoice,
  nextThemeChoice,
  parseThemeChoice,
  resolveTheme,
  saveThemeChoice,
  THEME_KEY,
  ThemeController,
  type ResolvedTheme,
  type ThemeStorage,
} from './theme';

class MemoryStorage implements ThemeStorage {
  data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const fakeRoot = () => ({ dataset: {} as DOMStringMap, style: {} as CSSStyleDeclaration }) as HTMLElement;

describe('theme resolve logic', () => {
  it('resolves auto from the OS preference and keeps explicit choices', () => {
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('defaults to auto and falls back on bad stored values', () => {
    expect(DEFAULT_THEME).toBe('auto');
    for (const bad of [null, undefined, '', 'Dark', 'blue', '{"theme":"dark"}', 42]) expect(parseThemeChoice(bad)).toBe('auto');
    expect(parseThemeChoice('light')).toBe('light');
  });

  it('cycles Dark → Light → Auto → Dark', () => {
    expect(nextThemeChoice('dark')).toBe('light');
    expect(nextThemeChoice('light')).toBe('auto');
    expect(nextThemeChoice('auto')).toBe('dark');
  });

  it('persists the choice and survives broken storage', () => {
    const s = new MemoryStorage();
    expect(loadThemeChoice(s)).toBe('auto');
    saveThemeChoice(s, 'dark');
    expect(s.getItem(THEME_KEY)).toBe('dark');
    expect(loadThemeChoice(s)).toBe('dark');
    s.setItem(THEME_KEY, 'neon');
    expect(loadThemeChoice(s)).toBe('auto');
    const throwing: ThemeStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadThemeChoice(throwing)).toBe('auto');
    expect(() => saveThemeChoice(throwing, 'light')).not.toThrow();
    expect(loadThemeChoice(null)).toBe('auto');
  });

  it('ThemeController sets data-theme, saves, and tells listeners', () => {
    const s = new MemoryStorage();
    s.setItem(THEME_KEY, 'light');
    const root = fakeRoot();
    const c = new ThemeController(root, s);
    expect(root.dataset.theme).toBe('light');
    const seen: ResolvedTheme[] = [];
    c.onChange((t) => seen.push(t));
    expect(c.cycle()).toBe('auto'); // Node has no matchMedia: Auto resolves to light
    expect(root.dataset.themeChoice).toBe('auto');
    expect(c.cycle()).toBe('dark');
    expect(root.dataset.theme).toBe('dark');
    expect(s.getItem(THEME_KEY)).toBe('dark');
    expect(seen).toEqual(['light', 'light', 'dark']);
    // A reload reads the saved choice back.
    expect(new ThemeController(fakeRoot(), s).choice).toBe('dark');
  });

  it('screenshots render with the light view and restore the current one', () => {
    setViewPalette(DARK_VIEW);
    const inside = withLightView(() => view.backgroundTop);
    expect(inside).toBe(LIGHT_VIEW.backgroundTop);
    expect(view.backgroundTop).toBe(DARK_VIEW.backgroundTop);
    setViewPalette(LIGHT_VIEW);
  });
});

// ---- WCAG contrast ----

type RGB = [number, number, number];

function parseColor(c: string): { rgb: RGB; alpha: number } {
  c = c.trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
  if (m) {
    const h = m[1]!.length === 3 ? [...m[1]!].map((x) => x + x).join('') : m[1]!;
    return { rgb: [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB, alpha: 1 };
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(c);
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { rgb: [+m[1]!, +m[2]!, +m[3]!], alpha: a };
  }
  throw new Error(`Unparsed colour: ${c}`);
}

const luminance = ([r, g, b]: RGB) => {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

const blend = (fg: RGB, bg: RGB, alpha: number): RGB => fg.map((v, i) => v * alpha + bg[i]! * (1 - alpha)) as RGB;

function contrast(fg: string, bg: string, opacity = 1): number {
  const b = parseColor(bg);
  const f = parseColor(fg);
  const front = blend(f.rgb, b.rgb, f.alpha * opacity);
  const [hi, lo] = [luminance(front), luminance(b.rgb)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The custom properties declared in a `selector { … }` block of styles.css. */
function themeVars(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf('}', start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[m[1]!] = m[2]!.trim();
  return vars;
}

const css: string = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const THEMES = {
  light: themeVars(css, ":root[data-theme='light']"),
  dark: themeVars(css, ":root[data-theme='dark']"),
};
const hiddenOpacity = parseFloat(/\.hidden-item > \.ol-kind \{[^}]*opacity:\s*([\d.]+)/.exec(css)![1]!);

const TEXT = 4.5; // normal text
const UI = 3; // large text, icons, focus rings, control boundaries that carry meaning

// [foreground var, background var, minimum ratio, where it shows]
const PAIRS: [string, string, number, string][] = [
  ['text', 'panel', TEXT, 'toolbar, status bar, panels, dialogs'],
  ['text', 'bg', TEXT, 'page background'],
  ['text', 'field-bg', TEXT, 'inputs, selects, buttons'],
  ['text', 'menu-bg', TEXT, 'menus'],
  ['text', 'menu-hover', TEXT, 'hovered menu item'],
  ['text', 'hover-bg', TEXT, 'hovered toolbar button'],
  ['text', 'active-bg', TEXT, 'active tool'],
  ['text', 'row-hover', TEXT, 'Outliner hovered row'],
  ['text', 'row-selected', TEXT, 'Outliner selected row'],
  ['text', 'soft-bg', TEXT, 'connect dialog status, code'],
  ['muted', 'panel', TEXT, 'hints, labels, Measurements label'],
  ['muted', 'field-bg', TEXT, 'muted text on fields'],
  ['muted', 'menu-bg', TEXT, 'menu shortcuts'],
  ['muted', 'menu-hover', TEXT, 'menu shortcuts, hovered'],
  ['muted', 'row-hover', TEXT, 'Outliner counts, hovered'],
  ['muted', 'row-selected', TEXT, 'Outliner counts, selected'],
  ['on-accent', 'accent-strong', TEXT, 'primary button'],
  ['ok', 'field-bg', TEXT, 'dialog parts ok'],
  ['bad', 'field-bg', TEXT, 'dialog parts bad'],
  ['bad', 'panel', TEXT, 'Agent log errors'],
  ['ok-text', 'ok-bg', TEXT, 'agent connected, connect ok'],
  ['bad', 'bad-bg', TEXT, 'connect failed'],
  ['warn', 'panel', TEXT, 'agent waiting'],
  ['edit-text', 'edit-bg', TEXT, 'agent connected with edit access'],
  ['hint-text', 'hint-bg', TEXT, '"find your model" hint'],
  ['accent', 'menu-bg', UI, 'menu check marks'],
  ['focus', 'panel', UI, 'focus ring on panels'],
  ['focus', 'field-bg', UI, 'focus ring on fields'],
  ['focus', 'menu-bg', UI, 'focus ring in menus'],
  ['accent', 'row-hover', UI, 'Outliner drop target'],
  ['toggle-off', 'panel', UI, 'Outliner eye/lock icons'],
  ['toggle-off', 'row-selected', UI, 'Outliner icons, selected row'],
  ['toggle-off', 'row-hover', UI, 'Outliner icons, hovered row'],
  ['toggle-on', 'panel', UI, 'Outliner hidden/locked icons'],
  ['toggle-on', 'row-selected', UI, 'Outliner hidden/locked icons, selected row'],
  ['component', 'panel', UI, 'Outliner component icon'],
  ['component', 'row-selected', UI, 'Outliner component icon, selected row'],
  ['warn-border', 'panel', UI, 'agent waiting border'],
  ['ok-border', 'panel', UI, 'agent connected border'],
  ['edit-border', 'panel', UI, 'agent edit border'],
];

describe('WCAG AA contrast of the theme variables', () => {
  for (const theme of ['light', 'dark'] as const) {
    const v = THEMES[theme];
    it(`${theme}: every colour variable is defined in both themes`, () => {
      expect(Object.keys(v).sort()).toEqual(Object.keys(THEMES[theme === 'light' ? 'dark' : 'light']).sort());
    });
    it(`${theme}: text and controls`, () => {
      const failures: string[] = [];
      for (const [fg, bg, min, where] of PAIRS) {
        expect(v[fg], `--${fg}`).toBeDefined();
        expect(v[bg], `--${bg}`).toBeDefined();
        const r = contrast(v[fg]!, v[bg]!);
        if (r < min) failures.push(`--${fg} on --${bg} (${where}): ${r.toFixed(2)} < ${min}`);
      }
      // Hidden Outliner rows are faded text: still AA.
      for (const bg of ['panel', 'row-selected', 'row-hover']) {
        const r = contrast(v.text!, v[bg]!, hiddenOpacity);
        if (r < TEXT) failures.push(`hidden row text on --${bg}: ${r.toFixed(2)} < ${TEXT}`);
      }
      expect(failures).toEqual([]);
    });
  }

  const palettes: [string, ViewPalette][] = [
    ['light', LIGHT_VIEW],
    ['dark', DARK_VIEW],
  ];
  for (const [name, p] of palettes) {
    it(`${name} viewport: lines, axes and labels read on the background`, () => {
      const failures: string[] = [];
      const check = (fg: string, bg: string, min: number, what: string) => {
        const r = contrast(fg, bg);
        if (r < min) failures.push(`${what}: ${r.toFixed(2)} < ${min}`);
      };
      for (const bg of [p.backgroundTop, p.backgroundBottom]) {
        for (const key of ['axisX', 'axisY', 'axisZ', 'inferX', 'inferY', 'inferZ', 'looseEdge', 'ink', 'inkSoft', 'guide', 'selection'] as const)
          check(p[key], bg, UI, `${key} on ${bg}`);
      }
      check(p.tooltipText, p.tooltipBg, TEXT, 'tooltip text');
      // View cube labels show on faces turned at least 20% toward you.
      for (const facing of [0.2, 0.6, 1]) {
        const s = Math.round(p.cubeShadeBase + p.cubeShadeRange * facing);
        check(p.cubeLabel, `rgb(${s}, ${s}, ${Math.min(255, s + 6)})`, TEXT, `cube label at facing ${facing}`);
      }
      expect(failures).toEqual([]);
    });
  }
});
