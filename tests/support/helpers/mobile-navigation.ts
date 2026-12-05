/**
 * Phone-side navigation helpers (mobile browser release).
 *
 * Below the 768px breakpoint the persistent sidebar is not in the layout: the
 * compact header names the current place and switches peer views, and every
 * other destination lives in the navigation drawer, which hosts the same
 * `SideNav`. These helpers therefore never reach for `nav.pm-side-nav` without
 * opening the drawer first — the desktop helper in
 * `tests/support/helpers/outline-navigation.ts` is deliberately left alone so
 * the ~20 desktop specs keep their existing path.
 */

import { expect, type Locator, type Page } from '@playwright/test';
import { DEMO_TOUR_SEEN_KEY } from '../../../src/adapters/ui/onboarding/demo-tour-preference';
import { loadHostedConfig } from '../../../scripts/hosted-config.mjs';

export const MOBILE_APP_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5199';

export type MobileViewId = 'outline' | 'visual' | 'gantt' | 'forecast';

/**
 * True when the target is one of the hosted demo hostnames (VANTAGE_DEMO_HOSTS
 * or deploy/hosted.json), where a first
 * visit auto-starts the tour and the demo analytics beacon loads.
 */
export function isDemoHost(): boolean {
  try {
    const host = new URL(MOBILE_APP_URL).hostname;
    return loadHostedConfig().demoHosts.includes(host);
  } catch {
    return false;
  }
}

/** Boots the app and waits for the workspace overview to be usable. */
export async function openMobileApp(page: Page): Promise<void> {
  // On a demo hostname the first visit auto-starts the onboarding tour, which
  // owns the screen (its scrim blocks the header). These specs are about the
  // shipped layout, not first-visit onboarding — the tour has its own spec and
  // only auto-starts on those hostnames, never on localhost.
  if (isDemoHost()) {
    await page.addInitScript((key: string) => {
      try {
        window.localStorage.setItem(key, '1');
      } catch {
        /* storage may be unavailable */
      }
    }, DEMO_TOUR_SEEN_KEY);
  }
  await page.goto(MOBILE_APP_URL);
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible({ timeout: 30_000 });
  // The boot-created project must exist before any navigation is driven
  // (tests/e2e/side-nav.spec.ts:218 documents the same init race).
  await expect(page.locator('.pm-project-card').first()).toBeVisible({ timeout: 30_000 });
}

/** The compact header's menu control. */
export function menuButton(page: Page) {
  return page.getByRole('button', { name: 'Menu', exact: true });
}

/** The navigation drawer, asserted open. */
export function navDrawer(page: Page) {
  return page.getByRole('dialog', { name: 'Menu' });
}

/** Opens the drawer and returns it. */
export async function openNavDrawer(page: Page) {
  await menuButton(page).click();
  const drawer = navDrawer(page);
  await expect(drawer).toBeVisible();
  return drawer;
}

/**
 * Opens the first project's Outline through the drawer. This is the phone
 * equivalent of `openFirstProjectOutline`.
 */
export async function openFirstProjectOutlineOnPhone(page: Page): Promise<void> {
  await openMobileApp(page);
  const drawer = await openNavDrawer(page);
  await drawer.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.locator('[role="tree"]')).toBeVisible();
  // The drawer is a destination picker: navigating closes it.
  await expect(navDrawer(page)).toHaveCount(0);
  await expect(outlineRows(page).first()).toBeVisible();
}

/** The phone Outline's compact one-line rows (`OutlineCompactRow`). */
export function outlineRows(page: Page): Locator {
  return page.locator('.pm-outline-crow');
}

/** The phone Outline's item detail sheet, whichever item it shows. */
export function outlineSheet(page: Page): Locator {
  return page.getByRole('dialog', { name: /^Details for / });
}

/** Taps a compact row and waits for its detail sheet. */
export async function openOutlineDetails(page: Page, row: Locator): Promise<Locator> {
  await row.click();
  const sheet = outlineSheet(page);
  await expect(sheet).toBeVisible();
  return sheet;
}

/** Closes the detail sheet with its close control and waits for it to go. */
export async function closeOutlineDetails(page: Page): Promise<void> {
  await outlineSheet(page).getByRole('button', { name: 'Close details' }).click();
  await expect(outlineSheet(page)).toHaveCount(0);
}

/** Renames an item through its detail sheet; the title commits on blur. */
export async function renameOutlineItem(page: Page, row: Locator, title: string): Promise<void> {
  const sheet = await openOutlineDetails(page, row);
  const input = sheet.getByRole('textbox', { name: 'Title' });
  await input.fill(title);
  await input.blur();
  await closeOutlineDetails(page);
}

/** Switches peer view from the compact header's labelled switcher. */
export async function switchMobileView(page: Page, view: MobileViewId): Promise<void> {
  await page.locator(`[data-mobile-view="${view}"]`).click();
}

/** Lands on a view and waits for its landmark. */
export async function expectMobileView(page: Page, view: MobileViewId): Promise<void> {
  const landmark = {
    outline: '[role="tree"]',
    // A project with no theme focused yet renders the written empty state
    // instead of the canvas (visual-tree-view.tsx).
    visual: '.pm-visual-tree-view, .pm-visual-tree-view-empty',
    gantt: '.pm-gantt-view',
    forecast: '.pm-forecast, .pm-delivery',
  }[view];
  await expect(page.locator(landmark).first()).toBeVisible({ timeout: 30_000 });
}

/** Page-level horizontal overflow, in CSS pixels (0 or less is correct). */
export async function pageOverflowPx(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** Asserts the document itself does not scroll horizontally. */
export async function expectNoPageOverflow(page: Page): Promise<void> {
  expect(await pageOverflowPx(page)).toBeLessThanOrEqual(1);
}

/** True when the current project viewport is on the phone side of the breakpoint. */
export function isPhoneViewport(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 768;
}
