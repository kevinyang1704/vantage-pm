/**
 * Mobile shell layout (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md steps 1 and 5).
 *
 * Runs in every project of `playwright.mobile.config.ts`: 320 / 390 / 430 px
 * portrait, phone landscape, and the two tablet widths that stay on the
 * desktop shell. Titles carry a `@shell` (runs everywhere) or `@phone` (gated
 * to the phone projects by the config's `grep`) tag, so a width-specific
 * expectation never needs an in-body `test.skip`, which the repository forbids
 * outside `tests/acceptance/`.
 */

import { expect, test } from '../support/fixtures';
import {
  expectNoPageOverflow,
  isPhoneViewport,
  menuButton,
  navDrawer,
  openFirstProjectOutlineOnPhone,
  openMobileApp,
  openNavDrawer,
  outlineRows,
  renameOutlineItem,
} from '../support/helpers/mobile-navigation';

test.describe('mobile shell layout', () => {
  test('@shell the shell fits the viewport and swaps navigation at the 768px breakpoint', async ({ page }) => {
    await openMobileApp(page);

    if (isPhoneViewport(page)) {
      // Compact header: a menu control and the current place name.
      await expect(page.locator('.pm-mobile-header')).toBeVisible();
      await expect(menuButton(page)).toBeVisible();
      await expect(page.locator('.pm-mobile-header__title')).not.toBeEmpty();
      // The persistent sidebar is only mounted inside an open drawer, so the
      // document never holds two navigation landmarks.
      await expect(page.locator('nav.pm-side-nav')).toHaveCount(0);
    } else {
      // At 768px and above the desktop shell is unchanged.
      await expect(page.locator('nav.pm-side-nav')).toBeVisible();
      await expect(page.locator('.pm-mobile-header')).toHaveCount(0);
    }

    await expectNoPageOverflow(page);
  });

  test('@phone an open project shows a labelled view switcher with 44px targets', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);

    for (const [view, label] of [
      ['outline', 'Outline'],
      ['visual', 'Visual Tree'],
      ['gantt', 'Gantt'],
      ['forecast', 'Forecast'],
      ['ideas', 'Idea Pad'],
    ] as const) {
      const control = page.locator(`[data-mobile-view="${view}"]`);
      await expect(control).toBeVisible();
      await expect(control).toHaveText(label);
      // Primary touch targets: 44 x 44 CSS pixels.
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(43);
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(43);
    }

    // The current view is marked for assistive technology, not by colour only.
    await expect(page.locator('[data-mobile-view="outline"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.pm-mobile-header__title')).not.toBeEmpty();
    await expectNoPageOverflow(page);
  });

  test('@phone long project and node names do not widen the page', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);

    const longTitle =
      'Platform capabilities that span several quarters, teams and dependency chains with a very long name';
    await renameOutlineItem(page, outlineRows(page).first(), longTitle);
    // The compact row truncates the title on one line instead of widening.
    await expect(outlineRows(page).first()).toContainText(longTitle);

    await expect(page.locator('.pm-mobile-header__title')).not.toBeEmpty();
    await expectNoPageOverflow(page);
  });

  test('@phone the drawer opens, closes with Escape and returns focus to the menu control', async ({ page }) => {
    await openMobileApp(page);

    const drawer = await openNavDrawer(page);
    await expect(drawer.getByRole('button', { name: 'Close menu', exact: true })).toBeFocused();
    await expect(drawer.locator('nav.pm-side-nav')).toBeVisible();
    // The drawer hosts the real navigation: its workspace control and projects
    // shelf are present, not a copy of them.
    await expect(drawer.locator('.pm-side-nav__workspace-control')).toBeVisible();
    await expect(drawer.locator('.pm-side-nav__project').first()).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(navDrawer(page)).toHaveCount(0);
    await expect(menuButton(page)).toBeFocused();

    // A scrim tap closes it too, and focus still comes back. Tap the scrim
    // beside the drawer, not at its own origin (which the drawer covers).
    await openNavDrawer(page);
    const viewport = page.viewportSize() ?? { width: 320, height: 568 };
    await page.getByTestId('nav-drawer-scrim').click({
      position: { x: viewport.width - 10, y: Math.round(viewport.height / 2) },
    });
    await expect(navDrawer(page)).toHaveCount(0);
    await expect(menuButton(page)).toBeFocused();

    await expectNoPageOverflow(page);
  });
});
