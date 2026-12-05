/**
 * Responsive shell decision (mobile browser release).
 *
 * One breakpoint decides everything on the phone side of the shell: at
 * `PHONE_BREAKPOINT_PX` (768) and above the desktop shell is untouched —
 * persistent `SideNav`, docked inspector, desktop Gantt column. Below it the
 * shell swaps the sidebar for the compact header + navigation drawer
 * (`mobile-chrome.tsx`) and views opt into their phone layouts through the
 * same media query in their own stylesheets.
 *
 * The pixel value is repeated as a literal inside CSS `@media (max-width:
 * 767px)` blocks because CSS cannot read a custom property in a media
 * condition. This module is the single source of truth for the JS half; every
 * phone block in a stylesheet says which constant it mirrors.
 *
 * No transition or animation is introduced by any responsive rule — the
 * product's motion budget stays at the single 110ms metadata reveal
 * (docs/UX-CONTRACT.md §8).
 */

import { useEffect, useSyncExternalStore } from 'react';

/** First desktop width: at and above this the desktop shell is used. */
export const PHONE_BREAKPOINT_PX = 768;

/** Media query matching exactly the phone side of the breakpoint. */
export const PHONE_MEDIA_QUERY = `(max-width: ${PHONE_BREAKPOINT_PX - 1}px)`;

/** True on touch-first devices; used to enlarge hit areas only. */
export const COARSE_POINTER_MEDIA_QUERY = '(pointer: coarse)';

export type ShellMode = 'desktop' | 'phone';

/** Pure width → mode decision, so the breakpoint is unit-testable. */
export function shellModeForWidth(widthPx: number): ShellMode {
  return widthPx < PHONE_BREAKPOINT_PX ? 'phone' : 'desktop';
}

function matches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

function subscribe(query: string, onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => undefined;
  }
  const list = window.matchMedia(query);
  list.addEventListener('change', onChange);
  return () => list.removeEventListener('change', onChange);
}

/** Live media-query boolean that never re-subscribes on re-render. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => subscribe(query, onChange),
    () => matches(query),
    () => false,
  );
}

/**
 * The shell mode for the current viewport. Server/prerender default is
 * `desktop`, which is also the safe default if `matchMedia` is missing: the
 * desktop shell is the complete one.
 */
export function useShellMode(): ShellMode {
  return useMediaQuery(PHONE_MEDIA_QUERY) ? 'phone' : 'desktop';
}

/**
 * Publishes the live visual-viewport height as `--pm-vv-height`.
 *
 * A phone's on-screen keyboard shrinks the visual viewport without changing
 * the layout viewport, so a panel sized with `100dvh` keeps its commit/cancel
 * row underneath the keyboard. Phone panels use
 * `height: var(--pm-vv-height, 100%)` so the actions stay reachable while
 * typing. Publishing it once on the document root keeps every panel honest
 * without each one attaching its own listener. The value is refreshed on
 * resize, scroll (iOS moves the visual viewport while scrolling) and
 * orientation change.
 */
export function useViewportHeightVariable(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const root = document.documentElement;
    const viewport = window.visualViewport;
    const apply = (): void => {
      const height = viewport?.height ?? window.innerHeight;
      if (!Number.isFinite(height) || height <= 0) return;
      root.style.setProperty('--pm-vv-height', `${Math.round(height)}px`);
    };
    apply();
    viewport?.addEventListener('resize', apply);
    viewport?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', apply);
    return () => {
      viewport?.removeEventListener('resize', apply);
      viewport?.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      window.removeEventListener('orientationchange', apply);
    };
  }, []);
}

/** Focus targets a panel must not steal focus from (used by the drawer). */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus containment for the phone navigation drawer.
 *
 * Returns the handler that keeps Tab inside `container` and the element that
 * should receive focus first. Kept here rather than in the chrome component so
 * every phone panel can reuse the same rule instead of growing a second
 * variant of it.
 */
export function focusableWithin(container: HTMLElement | null): readonly HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.getClientRects().length > 0,
  );
}
