/**
 * Idea Pad — E2E: throw ideas in, arrange and connect them, then add a group
 * to the plan as one feature. Ideas stay out of the plan until then.
 */

import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { openFirstProjectOutline } from '../support/helpers/outline-navigation';

const nav = (page: Page, name: string): Locator => page.locator('nav.pm-side-nav').getByRole('button', { name, exact: true });
const card = (page: Page, text: string): Locator => page.locator('.pm-idea-card').filter({ hasText: text });
const group = (page: Page): Locator => page.locator('.pm-idea-group');
const links = (page: Page): Locator => page.locator('.pm-idea-link');

async function openPad(page: Page): Promise<void> {
  await openFirstProjectOutline(page);
  await nav(page, 'Idea Pad').click();
  await expect(page.getByLabel('New idea')).toBeVisible();
}

async function paste(page: Page, text: string): Promise<void> {
  await page.getByLabel('New idea').evaluate((input, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  if (!found) throw new Error('not on screen');
  return found;
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

const IDEAS = '- Pay from one link\n- Show who has paid\n- What if one never pays?\n- Ship when every share is paid';

test.describe('Idea Pad', () => {
  test('dragging one card while another is being typed keeps what was typed', async ({ page }) => {
    await openPad(page);
    await paste(page, 'Alpha\nBravo');
    await card(page, 'Alpha').locator('.pm-idea-card__text').dblclick();
    await page.getByLabel('Card text').fill('Alpha, reworded');
    const bravo = await box(card(page, 'Bravo'));
    const from = { x: bravo.x + bravo.width / 2, y: bravo.y + bravo.height - 12 };
    await drag(page, from, { x: from.x + 40, y: from.y + 120 });

    await expect(card(page, 'Alpha, reworded')).toBeVisible();
    expect((await box(card(page, 'Bravo'))).y).toBeGreaterThan(bravo.y + 60);

    // A card that is still being written survives the same drag.
    const canvas = await box(page.locator('.pm-idea-canvas'));
    await page.mouse.dblclick(canvas.x + 120, canvas.y + canvas.height - 200);
    await page.getByLabel('Card text').fill('Charlie');
    const moved = await box(card(page, 'Bravo'));
    const grab = { x: moved.x + moved.width / 2, y: moved.y + moved.height - 12 };
    await drag(page, grab, { x: grab.x + 60, y: grab.y - 40 });
    await expect(card(page, 'Charlie')).toBeVisible();
  });

  test('captures ideas, keeps them across views and reloads, and out of the outline', async ({ page }) => {
    await openPad(page);
    await page.getByLabel('New idea').fill('Remember the last card');
    await page.getByLabel('New idea').press('Enter');
    await expect(card(page, 'Remember the last card')).toBeVisible();
    await paste(page, IDEAS);
    await expect(page.locator('.pm-idea-card')).toHaveCount(5);
    await expect(card(page, 'What if one never pays?')).toContainText('Question');

    await page.keyboard.press('Alt+1');
    await expect(page.locator('[role="tree"]')).toBeVisible();
    await expect(page.getByText('Pay from one link')).toHaveCount(0);
    await page.keyboard.press('Alt+5');
    await expect(page.locator('.pm-idea-card')).toHaveCount(5);

    await page.reload();
    await nav(page, 'Idea Pad').click();
    await expect(page.locator('.pm-idea-card')).toHaveCount(5);
  });

  test('double-click writes a card, Enter edits it, and undo and redo step through the pad only', async ({ page }) => {
    await openPad(page);
    const canvas = await box(page.locator('.pm-idea-canvas'));
    await page.mouse.dblclick(canvas.x + 300, canvas.y + 300);
    await page.getByLabel('Card text').fill('First thought');
    await page.getByLabel('Card text').press('Enter');
    await card(page, 'First thought').locator('.pm-idea-card__text').click();
    await page.keyboard.press('Enter');
    await page.getByLabel('Card text').fill('Second thought');
    await page.getByLabel('Card text').press('Enter');
    await expect(card(page, 'Second thought')).toBeVisible();

    await page.keyboard.press('Control+z');
    await expect(card(page, 'First thought')).toBeVisible();
    await page.keyboard.press('Control+Shift+z');
    await expect(card(page, 'Second thought')).toBeVisible();

    await card(page, 'Second thought').getByRole('button', { name: /Change kind/ }).click();
    await expect(card(page, 'Second thought')).toContainText('Question');
    await card(page, 'Second thought').locator('.pm-idea-card__text').click();
    await page.keyboard.press('Delete');
    await expect(page.locator('.pm-idea-card')).toHaveCount(0);
  });

  test('drags several cards together, and into a group that grows to hold them', async ({ page }) => {
    await openPad(page);
    await paste(page, IDEAS);
    await page.keyboard.press('Escape');
    const first = card(page, 'Pay from one link');
    const second = card(page, 'Show who has paid');
    await first.locator('.pm-idea-card__text').click();
    await second.locator('.pm-idea-card__text').click({ modifiers: ['Shift'] });
    await expect(page.getByRole('heading', { name: '2 cards selected' })).toBeVisible();

    const [a, b] = [await box(first), await box(second)];
    await drag(page, { x: a.x + 60, y: a.y + 50 }, { x: a.x + 60, y: a.y + 290 });
    expect((await box(first)).y - a.y).toBeCloseTo(240, 0);
    expect((await box(second)).y - b.y).toBeCloseTo(240, 0);

    await page.getByRole('button', { name: 'Group these cards' }).click();
    const before = await box(group(page));
    const loose = card(page, 'What if one never pays?');
    const from = await box(loose);
    await drag(page, { x: from.x + 60, y: from.y + 50 }, { x: before.x + before.width - 40, y: before.y + before.height - 30 });
    await expect(group(page)).toHaveAttribute('aria-label', /3 cards/);
    const [after, inside] = [await box(group(page)), await box(loose)];
    expect(inside.x + inside.width).toBeLessThanOrEqual(after.x + after.width);
    expect(inside.y + inside.height).toBeLessThanOrEqual(after.y + after.height);
  });

  test('connections: draw point to point, move an end, flip and delete', async ({ page }) => {
    await openPad(page);
    await paste(page, IDEAS);
    await page.keyboard.press('Escape');
    const [a, b, c] = [
      await box(card(page, 'Pay from one link')),
      await box(card(page, 'Show who has paid')),
      await box(card(page, 'Ship when every share is paid')),
    ];
    const right = (r: typeof a): { x: number; y: number } => ({ x: r.x + r.width, y: r.y + r.height / 2 });
    const left = (r: typeof a): { x: number; y: number } => ({ x: r.x, y: r.y + r.height / 2 });

    await page.mouse.move(right(a).x - 20, right(a).y);
    await drag(page, right(a), left(b));
    await expect(links(page)).toHaveAttribute('aria-label', 'Connection from Pay from one link to Show who has paid');

    // The new connection is selected, so its ends can be dragged straight away.
    const grip = await box(page.locator('[data-grip$=":to"]'));
    await drag(page, { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }, left(c));
    await expect(links(page)).toHaveAttribute('aria-label', 'Connection from Pay from one link to Ship when every share is paid');

    const bar = page.getByRole('toolbar', { name: 'Connection' });
    await bar.getByRole('button', { name: 'Flip' }).click();
    await expect(links(page)).toHaveAttribute('aria-label', 'Connection from Ship when every share is paid to Pay from one link');
    await bar.getByRole('button', { name: 'Delete' }).click();
    await expect(links(page)).toHaveCount(0);

    // Two clicks with the Connect tool do the same as a drag.
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.mouse.click(a.x + 60, a.y + 60);
    await page.mouse.click(b.x + 60, b.y + 60);
    await expect(links(page)).toHaveCount(1);
  });

  test('connects from the keyboard', async ({ page }) => {
    await openPad(page);
    await paste(page, 'One idea\nTwo ideas');
    await page.getByRole('button', { name: 'Zoom in' }).focus();
    await card(page, 'One idea').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('c');
    await card(page, 'Two ideas').focus();
    await page.keyboard.press('Enter');
    await expect(links(page)).toHaveAttribute('aria-label', 'Connection from One idea to Two ideas');
  });

  test('a group becomes one feature under the chosen component, in one undo step', async ({ page }) => {
    await openFirstProjectOutline(page);
    const row = page.locator('.pm-outline-row').first();
    await row.locator('input.pm-outline-row__title-input').fill('Checkout');
    await row.locator('input.pm-outline-row__title-input').blur();
    await nav(page, 'Idea Pad').click();
    await paste(page, IDEAS);
    const must = card(page, 'Ship when every share is paid').getByRole('button', { name: /Change kind/ });
    await must.click();
    await must.click();
    await expect(must).toHaveText('Must do');
    await page.locator('.pm-idea-canvas').press('Control+a');
    await page.getByRole('button', { name: 'Group these cards' }).click();
    await expect(group(page)).toContainText('Not in plan');

    await page.getByLabel('Feature name').fill('Split the bill');
    await page.getByLabel('Goes under').selectOption({ label: 'Checkout' });
    await page.getByRole('button', { name: 'Add to plan' }).click();
    await expect(page.getByRole('heading', { name: 'In the plan' })).toBeVisible();
    await expect(group(page)).toContainText('Feature');

    await page.getByRole('button', { name: 'Open in Outline' }).click();
    const titles = page.locator('input.pm-outline-row__title-input');
    await expect(titles.nth(1)).toHaveValue('Split the bill');
    await expect(page.locator('.pm-outline-row').nth(1)).toContainText('1 Open');
    await page.keyboard.press('Control+e');
    await page.getByRole('tab', { name: /Acceptance Criteria/ }).click();
    await expect(page.locator('.pm-inspector__ac-item')).toContainText('Ship when every share is paid');
    await page.keyboard.press('Control+e');

    // One undo takes the whole feature back out, and the pad notices.
    await titles.nth(1).blur();
    await page.keyboard.press('Control+z');
    await expect(titles).toHaveCount(1);
    await nav(page, 'Idea Pad').click();
    await expect(group(page)).toContainText('Not in plan');
  });

  test('taking a feature out of the plan keeps its cards', async ({ page }) => {
    await openPad(page);
    await page.getByLabel('New idea').fill('Tips for couriers');
    await page.getByLabel('New idea').press('Enter');
    await card(page, 'Tips for couriers').locator('.pm-idea-card__text').click();
    await page.getByRole('button', { name: 'Add to plan' }).click();
    await page.getByRole('button', { name: 'Take out of plan' }).click();
    await page.getByRole('button', { name: 'Delete feature' }).click();
    await expect(page.getByRole('heading', { name: 'Turn into a feature' })).toBeVisible();
    await expect(card(page, 'Tips for couriers')).toBeVisible();
    await nav(page, 'Outline').click();
    await expect(page.locator('[role="tree"]')).toBeVisible();
    await expect(page.locator('input.pm-outline-row__title-input')).toHaveCount(1);
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`has no accessibility violations in ${scheme} theme`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await openPad(page);
      const scan = async (): Promise<void> => {
        const { violations } = await new AxeBuilder({ page }).include('.pm-idea-pad').analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`)).toEqual([]);
      };
      await scan();
      await paste(page, IDEAS);
      await page.getByRole('button', { name: 'Group these cards' }).click();
      await page.getByLabel('New idea').fill('A loose card');
      await page.getByLabel('New idea').press('Enter');
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      const [from, to] = [await box(card(page, 'A loose card')), await box(card(page, 'Pay from one link'))];
      await page.mouse.click(from.x + 60, from.y + 50);
      await page.mouse.click(to.x + 60, to.y + 50);
      await expect(links(page)).toHaveCount(1);
      await scan();
      await group(page).locator('.pm-idea-group__title').click();
      await expect(page.getByRole('heading', { name: 'Turn into a feature' })).toBeVisible();
      await scan();
    });
  }
});
