import { nextThemeChoice, themeLabel, type ThemeChoice, type ThemeController } from './theme';

export const THEME_SHORTCUT = 'Shift+D';

// Monochrome icons in currentColor, so they follow the theme's text colour.
const ICONS: Record<ThemeChoice, string> = {
  light:
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="3.2" fill="currentColor"/><g stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M8 1v1.8M8 13.2V15M1 8h1.8M13.2 8H15M3.05 3.05l1.27 1.27M11.68 11.68l1.27 1.27M3.05 12.95l1.27-1.27M11.68 4.32l1.27-1.27"/></g></svg>',
  dark: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13.6 10.2A6 6 0 0 1 5.8 2.4a6 6 0 1 0 7.8 7.8z" fill="currentColor"/></svg>',
  auto: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/></svg>',
};

/** Toolbar button: shows the current choice and cycles Dark → Light → Auto. */
export function themeButton(theme: ThemeController): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'tool-btn theme-btn';
  button.id = 'theme-toggle';
  const refresh = () => {
    const choice = theme.choice;
    const now = choice === 'auto' ? `Auto (${themeLabel(theme.theme)})` : themeLabel(choice);
    button.innerHTML = ICONS[choice];
    button.title = `Theme: ${now} (${THEME_SHORTCUT}). Click for ${themeLabel(nextThemeChoice(choice))}; cycles Dark / Light / Auto.`;
    button.setAttribute('aria-label', `Theme: ${now}`);
    button.dataset.choice = choice;
  };
  theme.onChange(refresh);
  button.addEventListener('click', () => {
    button.blur(); // keep keyboard shortcuts going to the app
    theme.cycle();
  });
  return button;
}
