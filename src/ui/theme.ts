// UI theme: Dark, Light or Auto (follows the OS prefers-color-scheme, live).
// The resolved theme goes on <html data-theme="dark|light">; every UI colour is a CSS
// variable keyed on it (styles.css). index.html runs the same resolve logic inline
// before first paint, so keep THEME_KEY and the fallback in step with it.

export type ThemeChoice = 'dark' | 'light' | 'auto';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_KEY = 'shapeup3d.theme';
export const DEFAULT_THEME: ThemeChoice = 'auto';
const CHOICES: readonly ThemeChoice[] = ['dark', 'light', 'auto'];

/** A stored value as a choice; anything unknown (or missing) falls back to the default. */
export function parseThemeChoice(raw: unknown): ThemeChoice {
  return CHOICES.includes(raw as ThemeChoice) ? (raw as ThemeChoice) : DEFAULT_THEME;
}

export function resolveTheme(choice: ThemeChoice, prefersDark: boolean): ResolvedTheme {
  if (choice === 'auto') return prefersDark ? 'dark' : 'light';
  return choice;
}

/** The toggle button's cycle: Dark → Light → Auto → Dark. */
export function nextThemeChoice(choice: ThemeChoice): ThemeChoice {
  return CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length]!;
}

export function themeLabel(choice: ThemeChoice): string {
  return choice === 'auto' ? 'Auto' : choice === 'dark' ? 'Dark' : 'Light';
}

/** Storage that may be missing or throw (private mode, blocked cookies). */
export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadThemeChoice(storage: ThemeStorage | null): ThemeChoice {
  try {
    return parseThemeChoice(storage?.getItem(THEME_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

export function saveThemeChoice(storage: ThemeStorage | null, choice: ThemeChoice): void {
  try {
    storage?.setItem(THEME_KEY, choice);
  } catch {
    // Not remembered, but the theme still changes for this session.
  }
}

type Listener = (theme: ResolvedTheme, choice: ThemeChoice) => void;

/**
 * Owns the theme choice: loads and saves it, follows the OS setting in Auto, and
 * keeps <html data-theme> up to date. Listeners hear about every resolved change.
 */
export class ThemeController {
  private choiceValue: ThemeChoice;
  private readonly listeners = new Set<Listener>();
  private readonly media: MediaQueryList | null;

  constructor(
    private readonly root: HTMLElement = document.documentElement,
    private readonly storage: ThemeStorage | null = safeLocalStorage(),
  ) {
    this.choiceValue = loadThemeChoice(storage);
    this.media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
    this.media?.addEventListener('change', () => {
      if (this.choiceValue === 'auto') this.apply();
    });
    this.apply();
  }

  get choice(): ThemeChoice {
    return this.choiceValue;
  }

  get theme(): ResolvedTheme {
    return resolveTheme(this.choiceValue, this.media?.matches ?? false);
  }

  set(choice: ThemeChoice): void {
    this.choiceValue = parseThemeChoice(choice);
    saveThemeChoice(this.storage, this.choiceValue);
    this.apply();
  }

  cycle(): ThemeChoice {
    this.set(nextThemeChoice(this.choiceValue));
    return this.choiceValue;
  }

  onChange(listener: Listener): void {
    this.listeners.add(listener);
    listener(this.theme, this.choiceValue);
  }

  private apply(): void {
    const theme = this.theme;
    this.root.dataset.theme = theme;
    this.root.dataset.themeChoice = this.choiceValue;
    // Native controls (scrollbars, selects) follow too.
    this.root.style.colorScheme = theme;
    for (const l of this.listeners) l(theme, this.choiceValue);
  }
}

function safeLocalStorage(): ThemeStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
