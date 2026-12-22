/**
 * FP-910e25c1: clickable cycle-path steps in the Coherence Review Panel and
 * Cycle badges in the Edge Inspection Panel.
 *
 * One seeded project backs both surfaces: `Parent Theme` has two children in
 * opposite phases, and the two children unlock each other. That gives a
 * 2-node unlock cycle whose `Child Alpha → Child Beta` edge also breaks the
 * phase ordering rule — the cycle-only edge and the cycle+conflict edge the
 * badges have to tell apart. The cycle lives entirely below `Parent Theme`, so
 * the parent has no edges of its own and only `This Subtree` exposes them.
 */

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import AxeBuilder from '@axe-core/playwright';
import { openFirstProjectOutline } from '../support/helpers/outline-navigation';

/** Mirrors the shell's focusable-control rule (`src/adapters/ui/shell/responsive.ts`). */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Commit a row's title, then keep focus on its input so keyboard ops continue. */
async function renameRow(page: Page, index: number, title: string): Promise<void> {
  const input = page.locator('input.pm-outline-row__title-input').nth(index);
  await input.click();
  await input.fill(title);
  await input.press('Enter');
  await expect(page.locator('input.pm-outline-row__title-input').nth(index)).toHaveValue(title);
}

/** Give a row a node type through the inline type popover. */
async function setRowType(
  page: Page,
  index: number,
  label: 'Theme' | 'Feature',
): Promise<void> {
  const row = page.locator('.pm-outline-row').nth(index);
  await row.locator('.pm-outline-row__type-tag').click();
  await page.locator(`.pm-outline-row__type-dropdown button:has-text("${label}")`).click();
  await expect(row.locator('.pm-outline-row__type-tag')).toHaveText(label);
}

/** Create a sibling after `index` via Enter and return the new row's index. */
async function createSiblingAfter(page: Page, index: number): Promise<number> {
  await page.locator('input.pm-outline-row__title-input').nth(index).click();
  await page.keyboard.press('Enter');
  const next = index + 1;
  await expect(page.locator('input.pm-outline-row__title-input').nth(next)).toBeFocused();
  return next;
}

/** Assign a node to a phase through the Edit Planning & Metadata modal. */
async function assignPhase(page: Page, rowTitle: string, phaseName: string): Promise<void> {
  const row = page.locator('.pm-outline-row', { has: page.locator(`input[value="${rowTitle}"]`) });
  await row.locator('input.pm-outline-row__title-input').click();
  await page.keyboard.press('Control+k');
  const palette = page.locator('.pm-command-palette');
  await expect(palette).toBeVisible();
  await palette
    .locator('.pm-command-palette__item:has-text("Edit Planning & Metadata")')
    .click();

  const modal = page.locator('.pm-effort-modal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('.pm-effort-modal__node-title')).toHaveText(rowTitle);
  const phaseSelect = modal.locator('#phase-select');
  const optionValue = await phaseSelect
    .locator('option', { hasText: phaseName })
    .first()
    .getAttribute('value');
  expect(optionValue).toBeTruthy();
  await phaseSelect.selectOption(optionValue as string);
  await modal.locator('button[type="submit"]').click();
  await expect(modal).not.toBeVisible();
}

/**
 * Indent one row under its previous sibling with Tab. Waits for the row's input
 * to own focus and for the indent's commit to land (the tree's project
 * revision changes) before checking the depth, so a slow runner cannot apply
 * the keystroke to a stale outline.
 */
async function indentRow(page: Page, index: number): Promise<void> {
  const tree = page.locator('[role="tree"]');
  const input = page.locator('input.pm-outline-row__title-input').nth(index);
  await input.click();
  await expect(input).toBeFocused();
  const previousRevision = await tree.getAttribute('data-project-revision');
  await input.press('Tab');
  await expect.poll(() => tree.getAttribute('data-project-revision')).not.toBe(previousRevision);
  await expect(page.locator('.pm-outline-row').nth(index)).toHaveAttribute('aria-level', '2');
}

/** Seed the parent/children project with the 2-node unlock cycle. */
async function seedCycleWithDescendantConflict(page: Page): Promise<void> {
  await openFirstProjectOutline(page);

  await expect(page.locator('input.pm-outline-row__title-input')).toHaveCount(1);
  await renameRow(page, 0, 'Parent Theme');
  await setRowType(page, 0, 'Theme');

  const alphaIndex = await createSiblingAfter(page, 0);
  await renameRow(page, alphaIndex, 'Child Alpha');
  await setRowType(page, alphaIndex, 'Feature');

  const betaIndex = await createSiblingAfter(page, alphaIndex);
  await renameRow(page, betaIndex, 'Child Beta');
  await setRowType(page, betaIndex, 'Feature');

  // Nest both children under the parent Theme.
  await indentRow(page, alphaIndex);
  await indentRow(page, betaIndex);

  // Two phases, in the reverse order of the unlock edges below.
  await page.keyboard.press('Control+k');
  const palette = page.locator('.pm-command-palette');
  await expect(palette).toBeVisible();
  await palette.locator('.pm-command-palette__item:has-text("Manage Project Phases")').click();
  const phaseModal = page.locator('.pm-phase-modal');
  await expect(phaseModal).toBeVisible();
  for (const name of ['Phase 1', 'Phase 2']) {
    await phaseModal.locator('.pm-phase-modal__input').first().fill(name);
    await phaseModal.locator('button:has-text("Add Phase")').click();
    await expect(phaseModal.locator('.pm-phase-modal__phase-name', { hasText: name })).toBeVisible();
  }
  await phaseModal.locator('.pm-phase-modal__close-btn').click();
  await expect(phaseModal).not.toBeVisible();

  await assignPhase(page, 'Child Alpha', 'Phase 2');
  await assignPhase(page, 'Child Beta', 'Phase 1');

  // Child Alpha unlocks Child Beta: later phase unlocks earlier phase, so this
  // edge carries both a sequencing conflict and a cycle.
  await page.locator('input.pm-outline-row__title-input').nth(alphaIndex).click();
  await page.keyboard.press('Control+u');
  const panel = page.locator('.pm-edge-inspection-panel');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.pm-edge-inspection-panel__node-title')).toHaveText('Child Alpha');
  await addUnlockLink(panel, 'unlocks', 'Child Beta');
  await expect(panel.locator('.pm-edge-inspection-panel__section-title').nth(1)).toContainText(
    'Unlocks (1)',
  );

  // Child Beta unlocks Child Alpha: closes the 2-node loop.
  await page.locator('input.pm-outline-row__title-input').nth(betaIndex).click();
  await page.keyboard.press('Control+u');
  await expect(panel.locator('.pm-edge-inspection-panel__node-title')).toHaveText('Child Beta');
  await addUnlockLink(panel, 'unlocks', 'Child Alpha');
  await expect(panel.locator('.pm-edge-inspection-panel__section-title').nth(1)).toContainText(
    'Unlocks (1)',
  );
  await panel.locator('.pm-edge-inspection-panel__close-btn').click();
  await expect(panel).not.toBeVisible();
}

/** Add one unlock link through the panel's "Add Unlock Link" form. */
async function addUnlockLink(
  panel: Locator,
  direction: 'unlocks' | 'unlockedBy',
  targetTitle: string,
): Promise<void> {
  await panel.locator('#edge-direction').selectOption(direction);
  const targetSelect = panel.locator('#edge-target-node');
  const optionValue = await targetSelect
    .locator('option', { hasText: targetTitle })
    .first()
    .getAttribute('value');
  expect(optionValue).toBeTruthy();
  await targetSelect.selectOption(optionValue as string);
  await panel.locator('.pm-edge-inspection-panel__submit-btn').click();
}

/** Focus a row's title input by its authored title. */
async function focusRow(page: Page, title: string): Promise<void> {
  const input = page.locator(`input.pm-outline-row__title-input[value="${title}"]`);
  await input.click();
  await expect(input).toBeFocused();
}

/** Axe scan of one panel container in both colour schemes. */
async function expectNoAxeViolations(page: Page, container: string): Promise<void> {
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    const results = await new AxeBuilder({ page }).include(container).analyze();
    expect(results.violations).toEqual([]);
  }
  // Leave the page in the default scheme for the remaining assertions.
  await page.emulateMedia({ colorScheme: null });
}

test.describe('FP-910e25c1: cycle path steps and cycle edge badges', () => {
  test('keyboard activation of cycle steps, This Subtree badges and axe scans', async ({ page }) => {
    await seedCycleWithDescendantConflict(page);

    // ── Coherence Review Panel: the ordered, clickable cycle path ──────────
    await focusRow(page, 'Child Alpha');
    await page.keyboard.press('Control+e');
    await expect(page.getByTestId('node-inspector')).toBeVisible();
    await expect(page.locator('.pm-inspector__title')).toHaveText('Child Alpha');

    await page.keyboard.press('Control+Shift+C');
    const coherencePanel = page.locator('.pm-coherence-panel');
    await expect(coherencePanel).toBeVisible();

    const cyclePath = coherencePanel.locator('ol[aria-label="Cycle path"]');
    await expect(cyclePath).toBeVisible();
    const stepButtons = cyclePath.locator('.pm-coherence-panel__cycle-step-btn');
    await expect(stepButtons).toHaveCount(3);

    // Loop-closing order: the first and last step are the same node.
    await expect(stepButtons.nth(0)).toHaveAttribute('data-node-id', /.+/);
    expect(await stepButtons.nth(0).getAttribute('data-node-id')).toBe(
      await stepButtons.nth(2).getAttribute('data-node-id'),
    );
    expect(await stepButtons.nth(0).textContent()).toBe(await stepButtons.nth(2).textContent());

    const stepTitles = await stepButtons.allTextContents();

    // Tab across every step button: each is reachable in order.
    await stepButtons.nth(0).focus();
    await expect(stepButtons.nth(0)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(stepButtons.nth(1)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(stepButtons.nth(2)).toBeFocused();

    // Enter on step 0, Space on step 1, Enter on the loop-closing step 2.
    await stepButtons.nth(0).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.pm-inspector__title')).toHaveText(stepTitles[0]);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    await expect(page.locator('.pm-inspector__title')).toHaveText(stepTitles[1]);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('.pm-inspector__title')).toHaveText(stepTitles[2]);

    await expectNoAxeViolations(page, '.pm-coherence-panel');

    await coherencePanel.locator('.pm-coherence-panel__close-btn').click();
    await expect(coherencePanel).not.toBeVisible();
    await page.keyboard.press('Control+e');
    await expect(page.getByTestId('node-inspector')).not.toBeVisible();

    // ── Edge Inspection Panel: This Node scope on Child Alpha ──────────────
    const panel = page.locator('.pm-edge-inspection-panel');
    await focusRow(page, 'Child Alpha');
    await page.keyboard.press('Control+u');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.pm-edge-inspection-panel__node-title')).toHaveText('Child Alpha');
    await expect(panel.locator('.pm-edge-inspection-panel__scope-btn').first()).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    const inboundItem = panel
      .locator('.pm-edge-inspection-panel__item')
      .filter({ has: page.locator('button', { hasText: 'Child Beta' }) })
      .first();
    await expect(inboundItem.locator('.pm-edge-inspection-panel__cycle-badge')).toHaveText('Cycle');
    await expect(inboundItem.locator('.pm-edge-inspection-panel__violation-badge')).toHaveCount(0);

    const outboundItems = panel
      .locator('.pm-edge-inspection-panel__item')
      .filter({ has: page.locator('button', { hasText: 'Child Beta' }) });
    await expect(outboundItems).toHaveCount(2);
    await expect(
      outboundItems.nth(1).locator('.pm-edge-inspection-panel__cycle-badge'),
    ).toHaveText('Cycle');
    await expect(
      outboundItems.nth(1).locator('.pm-edge-inspection-panel__violation-badge'),
    ).toHaveText('Conflict');

    await expectNoAxeViolations(page, '.pm-edge-inspection-panel');
    await panel.locator('.pm-edge-inspection-panel__close-btn').click();
    await expect(panel).not.toBeVisible();

    // ── Edge Inspection Panel: This Node -> This Subtree on the parent ─────
    await focusRow(page, 'Parent Theme');
    await page.keyboard.press('Control+u');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.pm-edge-inspection-panel__node-title')).toHaveText('Parent Theme');
    await expect(panel.locator('.pm-edge-inspection-panel__section-title').nth(0)).toContainText(
      'Unlocked By (0)',
    );
    await expect(panel.locator('.pm-edge-inspection-panel__section-title').nth(1)).toContainText(
      'Unlocks (0)',
    );
    await expect(panel.locator('.pm-edge-inspection-panel__item')).toHaveCount(0);

    // Switch scope by keyboard, not by click.
    const subtreeButton = panel.locator('.pm-edge-inspection-panel__scope-btn', {
      hasText: 'This Subtree',
    });
    await subtreeButton.focus();
    await expect(subtreeButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(subtreeButton).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.locator('.pm-edge-inspection-panel__section-title').first()).toContainText(
      'Subtree Unlock Edges (2)',
    );

    const subtreeItems = panel.locator('.pm-edge-inspection-panel__item--subtree');
    await expect(subtreeItems).toHaveCount(2);
    const cycleOnlyCount = await subtreeItems.evaluateAll(
      (items) =>
        items.filter(
          (item) =>
            item.querySelector('.pm-edge-inspection-panel__cycle-badge') !== null &&
            item.querySelector('.pm-edge-inspection-panel__violation-badge') === null,
        ).length,
    );
    const bothCount = await subtreeItems.evaluateAll(
      (items) =>
        items.filter(
          (item) =>
            item.querySelector('.pm-edge-inspection-panel__cycle-badge') !== null &&
            item.querySelector('.pm-edge-inspection-panel__violation-badge') !== null,
        ).length,
    );
    const cleanCount = await subtreeItems.evaluateAll(
      (items) =>
        items.filter(
          (item) =>
            item.querySelector('.pm-edge-inspection-panel__cycle-badge') === null &&
            item.querySelector('.pm-edge-inspection-panel__violation-badge') === null,
        ).length,
    );
    expect([cycleOnlyCount, bothCount, cleanCount]).toEqual([1, 1, 0]);

    await expectNoAxeViolations(page, '.pm-edge-inspection-panel');
  });

  test('phone viewport keeps focus inside the populated coherence panel', async ({ page }) => {
    // Seed at the default desktop width: outline navigation lives in
    // `nav.pm-side-nav`, which below the phone breakpoint is mounted only
    // inside a closed navigation drawer.
    await seedCycleWithDescendantConflict(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.pm-mobile-header')).toBeVisible();

    await page.keyboard.press('Control+Shift+C');
    const coherencePanel = page.locator('.pm-coherence-panel');
    await expect(coherencePanel).toBeVisible();

    // The phone panel covers the app edge to edge.
    const viewportWidth = await page.evaluate(() => window.innerWidth);
    const box = await coherencePanel.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.round((box as { width: number }).width)).toBe(viewportWidth);

    const stepButtons = coherencePanel.locator('.pm-coherence-panel__cycle-step-btn');
    await expect(stepButtons).toHaveCount(3);
    await expect(stepButtons.first()).toBeVisible();

    // Collect the visible focusable controls in document order and focus the
    // first one; the cycle-step buttons are a subset of that list.
    const layout = await coherencePanel.evaluate((panel, selector) => {
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(
        (element) => element.getClientRects().length > 0,
      );
      const cycleStepIndices: number[] = [];
      focusable.forEach((element, index) => {
        if (element.classList.contains('pm-coherence-panel__cycle-step-btn')) {
          cycleStepIndices.push(index);
        }
      });
      focusable[0]?.focus();
      return { count: focusable.length, cycleStepIndices };
    }, FOCUSABLE_SELECTOR);
    expect(layout.cycleStepIndices).toHaveLength(3);
    expect(layout.count).toBeGreaterThan(3);

    /** Index of the focused control inside the panel's focusable list, or -1. */
    const activeIndex = (): Promise<number> =>
      coherencePanel.evaluate((panel, selector) => {
        const focusable = Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(
          (element) => element.getClientRects().length > 0,
        );
        return focusable.indexOf(document.activeElement as HTMLElement);
      }, FOCUSABLE_SELECTOR);

    // Tab forward: every visible focusable control (including each of the three
    // cycle-step buttons) receives focus in document order, and focus never
    // leaves the panel.
    for (let index = 0; index < layout.count; index += 1) {
      expect(await activeIndex()).toBe(index);
      await page.keyboard.press('Tab');
    }

    // Past the last control, focus wraps straight back to the first one.
    expect(await activeIndex()).toBe(0);

    // Shift+Tab from that same first control wraps straight to the last, with
    // no manual focus reset in between.
    await page.keyboard.press('Shift+Tab');
    expect(await activeIndex()).toBe(layout.count - 1);

    // Escape dismisses the phone panel.
    await page.keyboard.press('Escape');
    await expect(coherencePanel).not.toBeVisible();
  });
});
