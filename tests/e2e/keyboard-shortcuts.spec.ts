/**
 * Keyboard entry into a project and its outline:
 *   - Alt+digit opens a view from the workspace overview, not only inside a project
 *   - Enter creates the first node of an empty outline without a click on it
 *   - Alt+T / Alt+Shift+T step an item's type
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { openFirstProjectOutline } from '../support/helpers/outline-navigation';

const PRODUCT_APP_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const titles = 'input.pm-outline-row__title-input';

async function openOverview(page: Page): Promise<void> {
  await page.goto(PRODUCT_APP_URL);
  await expect(page.locator('.pm-project-card').first()).toBeVisible({ timeout: 15_000 });
}

test.describe('view shortcuts on the workspace overview', () => {
  for (const [key, view] of [['1', 'Outline'], ['2', 'Visual Tree'], ['3', 'Gantt'], ['4', 'Forecast'], ['5', 'Idea Pad']] as const) {
    test(`Alt+${key} opens the selected project in ${view}`, async ({ page }) => {
      await openOverview(page);
      await page.keyboard.press(`Alt+${key}`);
      await expect(page.locator('.pm-side-nav__item[aria-current="page"]')).toHaveAttribute('aria-label', view);
    });
  }

  test('a project name still being typed is kept, and an open dialog blocks the shortcut', async ({ page }) => {
    await openOverview(page);
    const nav = page.locator('nav.pm-side-nav');
    await nav.getByRole('button', { name: 'New project' }).click();
    await page.locator('.pm-project-card-name-input').fill('Typed name');
    await page.keyboard.press('Alt+1');
    await expect(page.getByRole('tree', { name: 'Typed name' })).toBeVisible();

    await nav.getByRole('button', { name: 'Overview' }).click();
    await page.locator('.pm-project-card', { hasText: 'Typed name' }).getByRole('button', { name: /delete/i }).click();
    await expect(page.locator('[aria-modal="true"]')).toBeVisible();
    await page.keyboard.press('Alt+1');
    await expect(page.locator('[aria-modal="true"]')).toBeVisible();
    await expect(page.getByRole('tree')).toHaveCount(0);
  });
});

test.describe('Enter on an empty outline', () => {
  test.beforeEach(async ({ page }) => {
    await openFirstProjectOutline(page);
    await page.keyboard.press('Shift+Delete');
    await expect(page.locator('.pm-outline-empty-state')).toBeVisible();
  });

  test('creates the first node right after the last one was deleted', async ({ page }) => {
    await page.keyboard.press('Enter');
    await expect(page.locator(titles)).toHaveCount(1);
    await expect(page.locator(titles)).toBeFocused();
  });

  test('creates one node after a click on the blank canvas or its message', async ({ page }) => {
    await page.getByRole('tree').click({ position: { x: 300, y: 200 } });
    await page.locator('.pm-outline-empty-state__copy').click();
    await page.keyboard.press('Enter');
    await expect(page.locator(titles)).toHaveCount(1);
    await expect(page.locator(titles)).toBeFocused();
  });

  test('creates one node after returning to the outline from another view', async ({ page }) => {
    await page.keyboard.press('Alt+3');
    await expect(page.locator('.pm-side-nav__item[aria-current="page"]')).toHaveAttribute('aria-label', 'Gantt');
    await page.keyboard.press('Alt+1');
    await expect(page.locator('.pm-outline-empty-state')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator(titles)).toHaveCount(1);
  });
});

test.describe('Alt+T type cycling', () => {
  test('steps forward and back while the title keeps focus and text, and persists', async ({ page }) => {
    await openFirstProjectOutline(page);
    const input = page.locator(titles).first();
    const row = page.locator('[role="treeitem"]').first();
    await expect(row).not.toHaveAttribute('data-node-type');
    await input.fill('Grow revenue');

    await page.keyboard.press('Alt+t');
    await expect(row).toHaveAttribute('data-node-type', 'Vision');
    await page.keyboard.press('Alt+t');
    await page.keyboard.press('Alt+t');
    await page.keyboard.press('Alt+t');
    await expect(row).toHaveAttribute('data-node-type', 'Feature');
    await page.keyboard.press('Alt+Shift+T');
    await page.keyboard.press('Alt+Shift+T');
    await expect(row).toHaveAttribute('data-node-type', 'Theme');
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Grow revenue');

    // Leaving and returning waits for the saves, then reads them back.
    await page.keyboard.press('Alt+3');
    await expect(page.locator('.pm-side-nav__item[aria-current="page"]')).toHaveAttribute('aria-label', 'Gantt');
    await page.keyboard.press('Alt+1');
    await expect(row).toHaveAttribute('data-node-type', 'Theme');
    await expect(input).toHaveValue('Grow revenue');
  });

  test('skips types its parent rules out', async ({ page }) => {
    await openFirstProjectOutline(page);
    const rows = page.locator('[role="treeitem"]');
    await page.locator(titles).first().fill('Component A');
    for (let i = 0; i < 3; i++) await page.keyboard.press('Alt+t');
    await expect(rows.first()).toHaveAttribute('data-node-type', 'Component');
    await page.keyboard.press('Enter');
    // Typed straight away, while the type changes above are still saving.
    await page.keyboard.type('Child');
    await page.keyboard.press('Tab');
    await expect(rows.nth(1)).toHaveAttribute('aria-level', '2');
    await expect(page.locator(titles).nth(1)).toHaveValue('Child');

    const seen: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      const before = await rows.nth(1).getAttribute('data-node-type');
      await page.keyboard.press('Alt+t');
      await expect.poll(() => rows.nth(1).getAttribute('data-node-type')).not.toBe(before);
      seen.push(await rows.nth(1).getAttribute('data-node-type'));
    }
    expect([...seen].sort()).toEqual(['Component', 'Feature', null].sort());
  });
});
