/**
 * OutlineRow focus regression (BF-7179b27d).
 *
 * Real browser proof that restoring a filtered-out row never pulls DOM focus
 * off the control the user just activated (a filter chip), while the mounted
 * row still follows focus for in-tree keyboard moves and inline body close.
 *
 * The page under test is the Vite-served harness in
 * `tests/e2e/support/outline-row-focus-harness.ts`, which mounts the real
 * `OutlineRow` component.
 */

import { expect, test } from '../support/fixtures';

const APPS_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const HARNESS_URL = `${APPS_URL}/tests/e2e/support/outline-row-focus-harness.html`;

const NOT_STARTED_ROW = '[data-node-id="feature-not-started"]';
const IN_PROGRESS_ROW = '[data-node-id="feature-in-progress"]';
const TITLE_INPUT = 'input.pm-outline-row__title-input';
const filterChip = (filterId: string): string => `button[data-filter-id="${filterId}"]`;

test.describe('OutlineRow focus', () => {
  test('keeps chip focus when a filter restores the previously focused row', async ({ page }) => {
    await page.goto(HARNESS_URL);

    // 1. Focus the Not started row's title input.
    await page.locator(`${NOT_STARTED_ROW} ${TITLE_INPUT}`).click();
    await expect(page.locator(`${NOT_STARTED_ROW} ${TITLE_INPUT}`)).toBeFocused();
    await expect(page.locator(NOT_STARTED_ROW)).toHaveAttribute('aria-selected', 'true');

    // 2. Select "In progress": the Not started row unmounts while focusedNodeId
    //    is retained, so the row can come back already selected.
    await page.locator(filterChip('in_progress')).click();
    await expect(page.locator(filterChip('in_progress'))).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(filterChip('in_progress'))).toBeFocused();
    await expect(page.locator(NOT_STARTED_ROW)).toHaveCount(0);

    // 3. From the chip strip, Home lands on "All".
    await page.keyboard.press('Home');
    await expect(page.locator(filterChip('all'))).toBeFocused();

    // 4. Enter activates "All": the Not started row remounts with
    //    aria-selected="true", but focus must stay on the activated chip.
    await page.keyboard.press('Enter');
    await expect(page.locator(filterChip('all'))).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(NOT_STARTED_ROW)).toHaveCount(1);
    await expect(page.locator(NOT_STARTED_ROW)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator(filterChip('all'))).toBeFocused();

    // 5. The chip strip is still keyboard navigable.
    await page.keyboard.press('ArrowRight');
    await expect(page.locator(filterChip('in_progress'))).toBeFocused();
  });

  test('moves focus between mounted rows and restores it after closing the body editor', async ({ page }) => {
    await page.goto(HARNESS_URL);

    // ArrowDown moves the focused row inside the tree, so the newly focused
    // mounted row takes DOM focus.
    await page.locator(`${IN_PROGRESS_ROW} ${TITLE_INPUT}`).click();
    await expect(page.locator(`${IN_PROGRESS_ROW} ${TITLE_INPUT}`)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator(`${NOT_STARTED_ROW} ${TITLE_INPUT}`)).toBeFocused();

    // Opening inline body editing focuses the textarea; Escape unmounts it, so
    // the row takes focus back for the keyboard user.
    await page.locator(`${NOT_STARTED_ROW} button.pm-outline-row__meta-btn--brief`).click();
    const bodyEditor = page.locator(`${NOT_STARTED_ROW} textarea.pm-md-editor`);
    await expect(bodyEditor).toBeVisible();
    await bodyEditor.click();
    await expect(bodyEditor).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(bodyEditor).toHaveCount(0);
    await expect(page.locator(`${NOT_STARTED_ROW} ${TITLE_INPUT}`)).toBeFocused();
  });
});
