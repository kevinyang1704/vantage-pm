/**
 * Theme switch: follow system, light or dark. A radio group of three real
 * buttons so it works with the keyboard and announces the current choice.
 * The choice is a browser-only UI preference (see theme-preference.ts).
 */
import { useCallback, useState, type KeyboardEvent } from 'react';
import {
  THEME_PREFERENCES,
  applyThemePreference,
  readThemePreference,
  writeThemePreference,
  type ThemePreference,
} from '../theme/theme-preference';
import './theme-switch.css';

const LABELS: Readonly<Record<ThemePreference, string>> = Object.freeze({
  system: 'System',
  light: 'Light',
  dark: 'Dark',
});

const storage = () => window.localStorage;

export function ThemeSwitch(): React.ReactElement {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference(storage));

  const choose = useCallback((next: ThemePreference) => {
    setPreference(next);
    writeThemePreference(storage, next);
    applyThemePreference(document.documentElement, next);
  }, []);

  // Arrow keys move the choice, as in a native radio group.
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const i = THEME_PREFERENCES.indexOf(preference);
    const step = e.key === 'ArrowRight' ? 1 : -1;
    const next = THEME_PREFERENCES[(i + step + THEME_PREFERENCES.length) % THEME_PREFERENCES.length];
    choose(next);
    const target = e.currentTarget.querySelector<HTMLButtonElement>(`[data-theme-choice="${next}"]`);
    target?.focus();
  }, [choose, preference]);

  return (
    <div className="pm-theme-switch" role="radiogroup" aria-label="Theme" onKeyDown={onKeyDown}>
      {THEME_PREFERENCES.map((p) => (
        <button
          key={p}
          type="button"
          role="radio"
          aria-checked={preference === p}
          tabIndex={preference === p ? 0 : -1}
          aria-label={`${LABELS[p]} theme`}
          data-theme-choice={p}
          className="pm-theme-switch__option"
          onClick={() => choose(p)}
        >
          {LABELS[p]}
        </button>
      ))}
    </div>
  );
}
