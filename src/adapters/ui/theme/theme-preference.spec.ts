import { describe, it, expect } from 'vitest';
import {
  THEME_PREFERENCE_KEY,
  parseThemePreference,
  readThemePreference,
  writeThemePreference,
  applyThemePreference,
} from './theme-preference';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

function fakeRoot() {
  const attrs = new Map<string, string>();
  return {
    attrs,
    setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    removeAttribute: (k: string) => { attrs.delete(k); },
  };
}

describe('theme preference', () => {
  it('parses only light and dark; anything else follows the system', () => {
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('system')).toBe('system');
    expect(parseThemePreference('DARK')).toBe('system');
    expect(parseThemePreference(null)).toBe('system');
  });

  it('round-trips an explicit choice and clears the key for system', () => {
    const s = memoryStorage();
    writeThemePreference(() => s, 'dark');
    expect(s.data.get(THEME_PREFERENCE_KEY)).toBe('dark');
    expect(readThemePreference(() => s)).toBe('dark');
    writeThemePreference(() => s, 'system');
    expect(s.data.has(THEME_PREFERENCE_KEY)).toBe(false);
    expect(readThemePreference(() => s)).toBe('system');
  });

  it('falls back to system when storage throws', () => {
    const throwing = () => { throw new Error('blocked'); };
    expect(readThemePreference(throwing)).toBe('system');
    expect(() => writeThemePreference(throwing, 'light')).not.toThrow();
  });

  it('sets data-theme for an explicit choice and removes it for system', () => {
    const root = fakeRoot();
    applyThemePreference(root, 'light');
    expect(root.attrs.get('data-theme')).toBe('light');
    applyThemePreference(root, 'system');
    expect(root.attrs.has('data-theme')).toBe(false);
  });
});
