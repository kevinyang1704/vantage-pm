/**
 * Phone Outline: compact tree, filter chips, "where you are" path and the
 * item detail sheet's structural actions.
 *
 * Builds a small synthetic plan from the seeded node with touch only, then
 * narrows it with the filter chips, reads the path bar, restructures from the
 * sheet (including a refused move, said in words) and closes the sheet with
 * Escape, which returns focus to the row.
 */

import { expect, test } from '../support/fixtures';
import type { Locator, Page } from '@playwright/test';
import {
  closeOutlineDetails,
  expectNoPageOverflow,
  openFirstProjectOutlineOnPhone,
  openOutlineDetails,
  outlineRows,
  outlineSheet,
  renameOutlineItem,
} from '../support/helpers/mobile-navigation';

/** Names the item shown in the open sheet. */
async function nameInSheet(sheet: Locator, title: string): Promise<void> {
  const input = sheet.getByRole('textbox', { name: 'Title' });
  await input.fill(title);
  await input.blur();
}

/** A status change to In progress asks for the expected span; skip it. */
async function setStatus(page: Page, sheet: Locator, label: string, value: string): Promise<void> {
  await sheet.getByRole('combobox', { name: 'Status' }).selectOption(value);
  await expect(sheet.getByRole('combobox', { name: 'Status' })).toHaveValue(value);
  const schedule = page.getByRole('button', { name: 'Close schedule editor' });
  if (value !== 'not_started') {
    await schedule.click();
    await expect(schedule).toHaveCount(0);
  }
  await expect(sheet).toContainText(label);
}

const filterChip = (page: Page, label: string) =>
  page
    .getByRole('group', { name: 'Show items' })
    .locator('.pm-outline-filter', {
      has: page.locator('.pm-outline-filter__pill', { hasText: new RegExp(`^${label}\\s*\\d+$`) }),
    });
const chipCount = (page: Page, label: string) => filterChip(page, label).locator('.pm-outline-filter__count');

test.describe('phone Outline: compact tree', () => {
  test('@phone filters, path and structural actions from the detail sheet', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);
    const rows = outlineRows(page);

    // Plan: Vision Alpha > Feature A (in progress), Feature B (not started).
    await renameOutlineItem(page, rows.first(), 'Vision Alpha');
    let sheet = await openOutlineDetails(page, rows.first());
    await sheet.getByRole('button', { name: 'Add child' }).click();
    await nameInSheet(sheet, 'Feature A');
    await setStatus(page, sheet, 'In progress', 'in_progress');
    await sheet.getByRole('button', { name: 'Add below' }).click();
    await expect(sheet.getByRole('textbox', { name: 'Title' })).toBeFocused();
    await nameInSheet(sheet, 'Feature B');
    await closeOutlineDetails(page);
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toHaveAttribute('aria-level', '2');

    // Chips count work items; "In progress" keeps the match and its parent.
    await expect(chipCount(page, 'All')).toHaveText('2');
    await expect(chipCount(page, 'In progress')).toHaveText('1');
    await filterChip(page, 'In progress').click();
    await expect(filterChip(page, 'In progress')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Vision Alpha');
    await expect(rows.nth(1)).toContainText('Feature A');

    // A chip with no matches says so and offers the way back.
    await filterChip(page, 'Delivered').click();
    await expect(rows).toHaveCount(0);
    await expect(page.getByText('Nothing matches this filter.')).toBeVisible();
    await page.getByRole('button', { name: 'Show all items' }).click();
    await expect(filterChip(page, 'All')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(3);

    // Chips and path steps are 44px targets.
    const chipBox = await filterChip(page, 'All').boundingBox();
    expect(chipBox?.height ?? 0).toBeGreaterThanOrEqual(43);

    // The path names the selected row's containers, and jumps back to one.
    sheet = await openOutlineDetails(page, rows.nth(1));
    await closeOutlineDetails(page);
    const path = page.getByRole('navigation', { name: 'Where you are' });
    const step = path.getByRole('button', { name: 'Vision Alpha' });
    await expect(step).toHaveAttribute('aria-current', 'location');
    const stepBox = await step.boundingBox();
    expect(stepBox?.height ?? 0).toBeGreaterThanOrEqual(43);
    await step.click();
    await expect(rows.first()).toBeFocused();
    await expect(path).toContainText('Top level');

    // Restructure from the sheet: Feature B moves up, then out to the top level.
    sheet = await openOutlineDetails(page, rows.nth(2));
    await sheet.getByRole('button', { name: 'Move up', exact: true }).click();
    await expect(rows.nth(1)).toContainText('Feature B');
    await sheet.getByRole('button', { name: 'Outdent', exact: true }).click();
    await expect(page.locator('.pm-outline-crow', { hasText: 'Feature B' })).toHaveAttribute('aria-level', '1');
    // A refused move is said in words, inside the sheet.
    await sheet.getByRole('button', { name: 'Outdent', exact: true }).click();
    await expect(sheet.getByRole('status')).toHaveText('Already at the top level');

    // Escape closes the sheet and gives focus back to the row.
    await page.keyboard.press('Escape');
    await expect(outlineSheet(page)).toHaveCount(0);
    await expect(page.locator('.pm-outline-crow', { hasText: 'Feature B' })).toBeFocused();

    await expectNoPageOverflow(page);
  });
});
