/**
 * Applies the saved theme before the app renders. Imported first by main.tsx
 * (the CSP forbids an inline script in index.html, so this is the earliest
 * same-origin hook). Without a saved choice it does nothing and the token CSS
 * follows prefers-color-scheme.
 */
import { applyThemePreference, readThemePreference } from '../adapters/ui/theme/theme-preference';

applyThemePreference(document.documentElement, readThemePreference(() => window.localStorage));
