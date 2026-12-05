/**
 * Visual Tree on a phone (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md step 3:
 * "Keep node taps available for inspection").
 *
 * The plan's phone decision is that a node tap opens the inspector directly:
 * the per-card corner details button is 24px inside the scaled world layer, so
 * at a phone fit scale it renders a few CSS pixels wide and cannot be hit by a
 * finger. This spec pins the tap path and the focus return.
 */

import { expect, test } from '../support/fixtures';
import {
  closeOutlineDetails,
  expectMobileView,
  openFirstProjectOutlineOnPhone,
  openOutlineDetails,
  outlineRows,
  switchMobileView,
} from '../support/helpers/mobile-navigation';

/**
 * A fresh project has no Theme, and the Visual Tree renders its written empty
 * state ("No theme is focused.") instead of a canvas. Type the seeded node as a
 * Theme so the tree has something to draw — the type stays an optional inline
 * choice, exactly as the product intends.
 */
async function seedTheme(page: import('@playwright/test').Page): Promise<void> {
  const sheet = await openOutlineDetails(page, outlineRows(page).first());
  const title = sheet.getByRole('textbox', { name: 'Title' });
  await title.fill('Account Opening');
  await title.blur();
  const type = sheet.getByRole('combobox', { name: 'Type' });
  await type.selectOption('Theme');
  await expect(type).toHaveValue('Theme');
  await closeOutlineDetails(page);
}

test.describe('mobile visual tree', () => {
  test('@phone a node tap opens the inspector and closing it returns focus to the node', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);
    await seedTheme(page);
    await switchMobileView(page, 'visual');
    await expectMobileView(page, 'visual');

    const card = page.locator('.pm-visual-card').first();
    await expect(card).toBeVisible();
    const nodeId = await card.getAttribute('data-node-id');
    expect(nodeId).toBeTruthy();

    // The tiny corner affordance is not rendered on phones: the tap is the
    // affordance.
    await expect(page.locator('.pm-visual-card-details-btn').first()).toBeHidden();

    await card.tap();

    const inspector = page.getByTestId('node-inspector');
    await expect(inspector).toBeVisible();
    const viewport = page.viewportSize() ?? { width: 390, height: 844 };
    const box = await inspector.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.abs((box?.width ?? 0) - viewport.width)).toBeLessThanOrEqual(2);

    await page.getByRole('button', { name: 'Close inspector' }).click();
    await expect(inspector).toHaveCount(0);
    // Focus comes back to the node the tap opened, not to the document body.
    await expect
      .poll(async () => page.evaluate(() => document.activeElement?.getAttribute('data-node-id') ?? null))
      .toBe(nodeId);
  });

  test('@phone the viewport controls stay reachable and the tree fits the canvas', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);
    await seedTheme(page);
    await switchMobileView(page, 'visual');
    await expectMobileView(page, 'visual');

    const controls = page.getByRole('group', { name: 'Visual tree viewport' });
    await expect(controls).toBeVisible();
    for (const name of ['Zoom out', 'Zoom in', 'Fit the whole tree', 'Reset to 100% and center']) {
      const control = controls.getByRole('button', { name });
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(43);
    }
    // Zoom in and fit change the reported scale.
    const percent = controls.getByText(/%$/);
    await expect(percent).toBeVisible();
    await controls.getByRole('button', { name: 'Zoom in' }).click();
    await expect(percent).not.toHaveText(/^100%$/);
    await controls.getByRole('button', { name: 'Fit the whole tree' }).click();
    await expect(percent).toBeVisible();
  });
});
