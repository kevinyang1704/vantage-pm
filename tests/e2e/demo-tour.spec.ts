import { expect, test } from '../support/fixtures';
import { fileURLToPath } from 'node:url';

const APP = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const DEMO = `${APP}/?demo=1`;
const SEEN_KEY = 'vantage.demo-tour.v1.seen';

test.describe('first-visit demo tour', () => {
  test('walks four spotlights, goes back, completes and replays without changing the project', async ({ page }) => {
    await page.goto(DEMO);
    const tour = page.getByRole('dialog', { name: 'Start with the bigger picture' });
    await expect(tour).toBeVisible();
    await expect(page.locator('[data-tour-target="overview"]')).toBeVisible();
    const selectedBefore = await page.locator('.pm-side-nav__current-title').textContent();
    await expect(tour.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Choose a project to explore' })).toBeVisible();
    await expect(page.locator('[data-tour-target="projects"]')).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Start with the bigger picture' })).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.locator('[data-tour-target="views"]')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.locator('[data-tour-target="actions"]')).toBeVisible();
    await expect(page.getByRole('dialog').getByRole('status')).toContainText('4 of 4');
    await page.getByRole('button', { name: 'Start exploring', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toBeFocused();
    expect(await page.locator('.pm-side-nav__current-title').textContent()).toBe(selectedBefore);
    await expect(page.locator('.pm-workspace-overview')).toBeVisible();
    expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe('1');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Start with the bigger picture' })).toBeVisible();
  });

  test('Skip and Escape remember dismissal and contain keyboard shortcuts', async ({ page }) => {
    await page.goto(DEMO);
    const tour = page.getByRole('dialog');
    await expect(tour).toBeVisible();
    await expect(tour.getByRole('button', { name: 'Next', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(tour.getByRole('button', { name: 'Skip tour', exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(tour.getByRole('button', { name: 'Next', exact: true })).toBeFocused();
    await page.keyboard.press('Control+k');
    await page.keyboard.press('Alt+4');
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(page.locator('.pm-workspace-overview')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tour).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toBeVisible();
    await expect(tour).toHaveCount(0);
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await expect(tour).toBeVisible();
    await tour.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(tour).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toBeVisible();
    await expect(tour).toHaveCount(0);
  });

  test('keeps the card usable with a narrow viewport, reduced motion and collapsed navigation', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(DEMO);
    await page.getByRole('dialog').getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 640 });
    for (let step = 0; step < 4; step += 1) {
      const card = page.locator('.pm-demo-tour__card');
      await expect(card).toBeVisible();
      await expect.poll(async () => {
        const box = await card.boundingBox();
        return Boolean(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 640);
      }).toBe(true);
      await page.getByRole('dialog').getByRole('button', { name: step === 3 ? 'Start exploring' : 'Next', exact: true }).click();
    }
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('storage denial does not break dismissal or replay', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new DOMException('Blocked', 'SecurityError'); } });
    });
    await page.goto(DEMO);
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('does not appear on ordinary local app visits', async ({ page }) => {
    await page.goto(APP);
    await expect(page.locator('.pm-side-nav__current-card')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toHaveCount(0);
  });

  test('retries a pending replay when a competing modal closes without a prop change', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.evaluate(() => {
      const competing = document.createElement('dialog');
      competing.id = 'synthetic-competing-modal';
      competing.setAttribute('aria-label', 'Synthetic competing modal');
      competing.textContent = 'Synthetic modal for testing tutorial deferral';
      document.body.append(competing);
      competing.showModal();
      document.querySelector<HTMLButtonElement>('[data-demo-tour-replay]')?.click();
    });
    await expect(page.getByRole('dialog', { name: 'Synthetic competing modal' })).toBeVisible();
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.evaluate(() => {
      const competing = document.querySelector<HTMLDialogElement>('#synthetic-competing-modal');
      competing?.close();
      competing?.remove();
    });
    await expect(page.getByRole('dialog', { name: 'Start with the bigger picture' })).toBeVisible();
  });

  test('resumes an interrupted manual tour at the current step after readiness recovers', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Choose a project to explore' })).toBeVisible();
    // Simulate an external app action opening a real app modal while onboarding
    // owns focus. Programmatic clicks bypass the native dialog's inert surface.
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('.pm-side-nav__workspace-control')?.click());
    await expect(page.locator('.pm-side-nav__workspace-menu')).toBeAttached();
    await page.evaluate(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('.pm-side-nav__workspace-menu button'))
        .find((button) => button.textContent?.trim() === 'New workspace…')?.click();
    });
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'New workspace', exact: true })).toBeVisible();
    await page.getByRole('dialog', { name: 'New workspace', exact: true }).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Choose a project to explore' })).toBeVisible();
    await expect(page.locator('[data-tour-target="projects"]')).toBeVisible();
  });

  test('disables replay with an explanation in an empty workspace', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.locator('.pm-side-nav__workspace-control').click();
    await page.getByRole('menuitem', { name: 'New workspace…', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Synthetic empty demo workspace');
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
    const replay = page.getByRole('button', { name: 'Replay tour', exact: true });
    await expect(replay).toBeDisabled();
    await expect(replay).toHaveAttribute('title', 'Create or select a project to replay the tour');
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
    await expect(replay).toBeDisabled();
    await expect(replay).toHaveAttribute('aria-label', 'Replay tour');
  });

  test('keeps an Alpha Stock project tour dismissed across reload, collapse and mobile resize until explicit replay', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByTestId('import-trigger').click();
    await (await chooserPromise).setFiles(fileURLToPath(new URL('../../docs/demo/alpha-stock-trading-app-demo.pmapp.json', import.meta.url)));
    // Import now opens a review dialog (standalone, merge or branch) before anything is written.
    await page.getByRole('dialog').getByRole('button', { name: 'Import project', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const copies = page.locator('.pm-side-nav__project').filter({ hasText: 'Alpha Stock Trading App - Demo Project' });
    await expect(copies).toHaveCount(2);
    const demo = copies.last();
    await expect(demo).toBeVisible();
    await demo.click();
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText('Alpha Stock Trading App - Demo Project');
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    for (let step = 0; step < 3; step += 1) await page.getByRole('dialog').getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Start exploring', exact: true }).click();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Replay tour', exact: true })).toBeEnabled();
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.getByRole('button', { name: 'Replay tour', exact: true }).click();
    await expect(page.locator('.pm-demo-tour')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Expand navigation', exact: true })).toBeVisible();
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 640 });
    // Below 768px the persistent sidebar is replaced by the compact header and
    // a navigation drawer that hosts the same SideNav (mobile browser
    // release), so the replay control is reached through that drawer. The tour
    // defers while the drawer is a modal surface, so it opens once it closes.
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    const phoneNav = page.getByRole('dialog', { name: 'Menu' });
    const replayOnPhone = phoneNav.getByRole('button', { name: 'Replay tour', exact: true });
    await expect(replayOnPhone).toBeEnabled();
    await replayOnPhone.click();
    // The tour opens and, on a phone, reveals the navigation drawer behind it
    // so the first step can spotlight the real workspace control.
    await expect(page.getByRole('dialog', { name: 'Start with the bigger picture' })).toBeVisible();
  });
});
