/**
 * Core phone workflow (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md, "Core
 * workflow" acceptance).
 *
 * Open a project, switch views, expand a branch, inspect a node, add an untyped
 * node and rename it — with touch, at phone width, through the compact row's
 * detail sheet. Then prove the rename survives a reload. The cancel path (an
 * unchanged title after an abandoned edit) is covered in
 * `panels.mobile.spec.ts`, because the sheet's title commits on blur while
 * dialogs have an explicit Cancel.
 */

import { expect, test } from '../support/fixtures';
import {
  closeOutlineDetails,
  expectMobileView,
  expectNoPageOverflow,
  openFirstProjectOutlineOnPhone,
  openOutlineDetails,
  outlineRows,
  outlineSheet,
  renameOutlineItem,
  switchMobileView,
} from '../support/helpers/mobile-navigation';

test.describe('mobile core workflow', () => {
  test('@phone expand, inspect, add an untyped node and rename it', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);

    const rows = outlineRows(page);
    await expect(rows).toHaveCount(1);

    // Name the seeded node through its detail sheet; closing the sheet gives
    // focus back to the row it was opened from.
    await renameOutlineItem(page, rows.first(), 'Vision Alpha');
    await expect(rows.first()).toContainText('Vision Alpha');
    await expect(rows.first()).toBeFocused();

    // Add a child from the sheet. The new item opens in the sheet, ready to be
    // named, with its type left unset.
    const sheet = await openOutlineDetails(page, rows.first());
    await sheet.getByRole('button', { name: 'Add child' }).click();
    await expect(rows).toHaveCount(2);
    const title = sheet.getByRole('textbox', { name: 'Title' });
    await expect(title).toBeFocused();
    await expect(sheet.getByRole('combobox', { name: 'Type' })).toHaveValue('');
    await expect(sheet).toContainText('Item in Vision Alpha');

    // Rename it.
    await title.fill('Child Beta');
    await title.blur();
    await closeOutlineDetails(page);
    await expect(rows.nth(1)).toContainText('Child Beta');

    // The hierarchy is real: the child is one aria-level deeper than its parent.
    await expect(rows.nth(0)).toHaveAttribute('aria-level', '1');
    await expect(rows.nth(1)).toHaveAttribute('aria-level', '2');

    // Expand/collapse through the disclosure control.
    const collapse = page.getByRole('button', { name: 'Collapse Vision Alpha' });
    await expect(collapse).toBeVisible();
    // Touch targets on the disclosure control.
    const caretBox = await collapse.boundingBox();
    expect(caretBox?.width ?? 0).toBeGreaterThanOrEqual(43);
    expect(caretBox?.height ?? 0).toBeGreaterThanOrEqual(43);
    await collapse.click();
    await expect(rows).toHaveCount(1);
    await page.getByRole('button', { name: 'Expand Vision Alpha' }).click();
    await expect(rows).toHaveCount(2);

    // Inspect the node from its sheet: a full-width phone panel with a
    // reachable close action.
    const details = await openOutlineDetails(page, rows.first());
    await details.getByRole('button', { name: /^Brief/ }).click();
    await expect(outlineSheet(page)).toHaveCount(0);
    const inspector = page.getByTestId('node-inspector');
    await expect(inspector).toBeVisible();
    const viewport = page.viewportSize() ?? { width: 390, height: 844 };
    const panel = await inspector.boundingBox();
    expect(panel).not.toBeNull();
    expect(Math.abs((panel?.width ?? 0) - viewport.width)).toBeLessThanOrEqual(2);
    const close = page.getByRole('button', { name: 'Close inspector' });
    await expect(close).toBeVisible();
    const closeBox = await close.boundingBox();
    expect(closeBox?.width ?? 0).toBeGreaterThanOrEqual(43);
    expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(43);
    await close.click();
    await expect(inspector).toHaveCount(0);
    // Focus returns to the row the panel was opened for.
    await expect(rows.first()).toBeFocused();

    await expectNoPageOverflow(page);

    // Both renames survive a reload.
    await openFirstProjectOutlineOnPhone(page);
    await expect(outlineRows(page).first()).toContainText('Vision Alpha');
    await expect(outlineRows(page).nth(1)).toContainText('Child Beta');
    await expect(outlineRows(page).nth(1)).toHaveAttribute('aria-level', '2');
  });

  test('@phone switches peer views through the header without leaving the page', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);

    for (const view of ['visual', 'gantt', 'forecast', 'outline'] as const) {
      await switchMobileView(page, view);
      await expectMobileView(page, view);
      await expect(page.locator(`[data-mobile-view="${view}"]`)).toHaveAttribute('aria-current', 'page');
      await expectNoPageOverflow(page);
    }

    // The header keeps naming the project while the view changes underneath.
    await expect(page.locator('.pm-mobile-header__title')).not.toBeEmpty();
  });
});
