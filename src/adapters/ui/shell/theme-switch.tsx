/**
 * Theme switch: follow system, light or dark. A radio group of three real
 * buttons so it works with the keyboard and announces the current choice.
 * The choice is a browser-only UI preference (see theme-preference.ts).
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import {
  THEME_PREFERENCES,
  THEME_PREFERENCE_CHANGE_EVENT,
  applyThemePreference,
  parseThemePreference,
  readThemePreferenceChangeDetail,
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
  // On mount the radio follows the theme actually applied to the root element,
  // not storage: storage can throw or hold a stale value, and on a phone this
  // component mounts late — when the navigation drawer opens — after a palette
  // toggle has already changed the root attribute.
  const [preference, setPreference] = useState<ThemePreference>(() =>
    parseThemePreference(typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme')),
  );

  // After mount the radio follows the change event, which carries the choice
  // that actually won.
  useEffect(() => {
    const sync = (e: Event) => {
      const p = readThemePreferenceChangeDetail(e);
      if (p) setPreference(p);
    };
    window.addEventListener(THEME_PREFERENCE_CHANGE_EVENT, sync);
    return () => window.removeEventListener(THEME_PREFERENCE_CHANGE_EVENT, sync);
  }, []);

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
