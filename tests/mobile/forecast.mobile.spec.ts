/**
 * Phone Forecast: what ships when, drill into a sprint, move work, preview.
 *
 * Uses the synthetic demo project (`?demo=1` on a local host), whose sprint
 * plan is configured, so the milestones and sprints are real projections of
 * its plan. `@phone` gates this to the phone projects of
 * `playwright.mobile.config.ts`.
 */

import { expect, test } from '../support/fixtures';
import { expectNoPageOverflow, MOBILE_APP_URL, openNavDrawer } from '../support/helpers/mobile-navigation';

async function openDemoForecastOnPhone(page: import('@playwright/test').Page): Promise<void> {
  await page.goto(`${MOBILE_APP_URL}/?demo=1`);
  const tour = page.getByRole('dialog', { name: 'Start with the bigger picture' });
  await expect(tour).toBeVisible({ timeout: 30_000 });
  await tour.getByRole('button', { name: 'Skip tour', exact: true }).click();
  await expect(tour).toHaveCount(0);

  const drawer = await openNavDrawer(page);
  await drawer.getByRole('button', { name: 'Forecast', exact: true }).click();
  // The merged fixtures seed the Forecast view preference to the planning
  // list; switch to the Delivery Board through its own control.
  const toBoard = page.getByRole('button', { name: 'Delivery board', exact: true });
  await expect(toBoard.first()).toBeVisible({ timeout: 30_000 });
  await toBoard.first().click();
  await expect(page.getByRole('heading', { name: 'What ships when' })).toBeVisible({ timeout: 30_000 });
}

test.describe('phone forecast', () => {
  test('@phone milestones open their ship sprint, and an item opens the move sheet', async ({ page }) => {
    await openDemoForecastOnPhone(page);
    const milestones = page.getByRole('list', { name: 'Milestones' }).getByRole('listitem');
    await expect(milestones.first()).toBeVisible();
    expect(await milestones.count()).toBeGreaterThan(0);
    await expectNoPageOverflow(page);

    // "Ships in Sprint N" opens that sprint.
    const ships = page.getByRole('button', { name: /^Ships in Sprint \d+/ }).first();
    const label = (await ships.textContent()) ?? '';
    const sprint = /Sprint (\d+)/.exec(label)?.[1];
    expect(sprint).toBeTruthy();
    await ships.click();
    await expect(page.getByRole('heading', { name: `Sprint ${sprint}` })).toBeVisible();
    await expectNoPageOverflow(page);

    // An item opens the move sheet; every sprint says whether it fits.
    const item = page.getByRole('button', { name: /Move to a sprint$/ }).first();
    await item.click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('radio', { checked: true })).toHaveCount(1);
    expect(await sheet.getByRole('radio').count()).toBeGreaterThan(1);

    // Escape closes it and gives focus back to the item.
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(item).toBeFocused();

    // Back to the milestones.
    await page.getByRole('button', { name: 'What ships when' }).click();
    await expect(page.getByRole('heading', { name: 'What ships when' })).toBeVisible();
  });

  test('@phone a sprint in a milestone strip opens directly, and What if starts an unsaved preview', async ({ page }) => {
    await openDemoForecastOnPhone(page);

    const firstStripCell = page.getByRole('group', { name: /^Sprints for / }).first().getByRole('button').first();
    const cellLabel = (await firstStripCell.getAttribute('aria-label')) ?? '';
    const sprint = /Sprint (\d+)/.exec(cellLabel)?.[1];
    await firstStripCell.click();
    await expect(page.getByRole('heading', { name: `Sprint ${sprint}` })).toBeVisible();
    await page.getByRole('button', { name: 'What ships when' }).click();

    await page.getByRole('button', { name: /What if/ }).click();
    await page.getByRole('button', { name: /^Move work yourself/ }).click();
    const banner = page.getByRole('status').filter({ hasText: 'Preview · not saved' });
    await expect(banner).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await banner.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByText('Preview · not saved')).toHaveCount(0);
  });

  test('@phone add engineers previews earlier dates and applies the new team capacity', async ({ page }) => {
    await openDemoForecastOnPhone(page);
    const capacity = page.locator('.pm-phone-forecast__home-head .pm-phone-forecast__muted');
    const before = Number(/(\d+) pts/.exec((await capacity.textContent()) ?? '')?.[1]);
    expect(before).toBeGreaterThan(0);

    await page.getByRole('button', { name: /What if/ }).click();
    await page.getByRole('button', { name: /^Add engineers/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Add engineers' });
    await sheet.getByRole('radio', { name: '+2' }).click();
    await expect(sheet.locator('.pm-phone-forecast__effect')).toContainText('Team capacity');
    await sheet.getByRole('button', { name: 'Preview on the plan' }).click();

    const banner = page.getByRole('status').filter({ hasText: 'Preview · not saved' });
    await expect(banner).toContainText('+2 engineers from Sprint');
    await expect(banner.getByRole('button', { name: 'Apply' })).toBeEnabled();
    await banner.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByText('Preview · not saved')).toHaveCount(0);
    await expect(capacity).not.toHaveText(`${before} pts / sprint`);
    const after = Number(/(\d+) pts/.exec((await capacity.textContent()) ?? '')?.[1]);
    expect(after).toBeGreaterThan(before);
  });

  test('@phone re-prioritize opens on the vision\'s themes and previews the new order', async ({ page }) => {
    await openDemoForecastOnPhone(page);
    await page.getByRole('button', { name: /What if/ }).click();
    await page.getByRole('button', { name: /^Re-prioritize/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Re-prioritize' });
    // One vision: the sheet opens on its themes.
    const order = sheet.getByRole('list', { name: 'Order of themes' });
    await expect(order.getByRole('listitem').first()).toBeVisible();
    const last = order.getByRole('listitem').last();
    const lastTitle = (await last.locator('.pm-phone-forecast__priority-title').textContent()) ?? '';
    expect(lastTitle).not.toBe('');

    // Moving a theme up and back down changes nothing.
    await sheet.getByRole('button', { name: `Move ${lastTitle} up` }).click();
    await sheet.getByRole('button', { name: `Move ${lastTitle} down` }).click();
    await expect(sheet.locator('.pm-phone-forecast__effect')).toContainText("Same as today's plan.");

    // Put it first and preview.
    for (let i = 0; i < 6; i += 1) {
      const up = sheet.getByRole('button', { name: `Move ${lastTitle} up` });
      if (await up.isDisabled()) break;
      await up.click();
    }
    await expect(order.getByRole('listitem').first()).toContainText(lastTitle);
    await sheet.getByRole('button', { name: 'Preview on the plan' }).click();
    const banner = page.getByRole('status').filter({ hasText: 'Preview · not saved' });
    await expect(banner).toContainText('New priority order');
    await banner.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByText('Preview · not saved')).toHaveCount(0);
  });
});
