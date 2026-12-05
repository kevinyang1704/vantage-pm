/**
 * Light / dark / follow-system theme preference.
 *
 * Browser-only UI preference, never part of authored project data or the
 * repository storage format. Stored under its own versioned key, the same
 * pattern as `vantage.demo-tour.v1.seen`.
 *
 * The generated token CSS already carries every theme:
 *   - no `data-theme` on <html>          → follows `prefers-color-scheme`
 *   - `data-theme="light" | "dark"`      → the explicit choice wins
 * so applying a preference is only setting or removing that attribute.
 */

export const THEME_PREFERENCE_KEY = 'vantage.ui.theme.v1';

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_PREFERENCES: readonly ThemePreference[] = Object.freeze(['system', 'light', 'dark']);

export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  return raw === 'light' || raw === 'dark' ? raw : 'system';
}

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readThemePreference(storage: () => PreferenceStorage): ThemePreference {
  try { return parseThemePreference(storage().getItem(THEME_PREFERENCE_KEY)); }
  catch { return 'system'; }
}

export function writeThemePreference(storage: () => PreferenceStorage, preference: ThemePreference): void {
  try {
    if (preference === 'system') storage().removeItem(THEME_PREFERENCE_KEY);
    else storage().setItem(THEME_PREFERENCE_KEY, preference);
  } catch { /* Browser privacy settings must not interrupt the app. */ }
}

/** Sets or clears `data-theme` on the root element. `system` clears it so the media query decides. */
export function applyThemePreference(root: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>, preference: ThemePreference): void {
  if (preference === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', preference);
}
