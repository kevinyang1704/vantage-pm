/**
 * Ctrl+K command palette coverage for the navigation, theme, project and
 * Inspector commands (FR-11).
 *
 * Every new command is reachable with an empty query, searchable by keyword,
 * guarded when it cannot run, and — where it can mutate the app — routed
 * through the same safety nets a click would hit.
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { openFirstProjectOutline } from '../support/helpers/outline-navigation';

const PRODUCT_APP_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5173';

const NEW_LABELS = [
  'Go to Workspace Overview',
  'Switch to Outline View',
  'Switch to Visual Tree View',
  'Switch to Gantt View',
  'Toggle Light/Dark Theme',
  'New Project',
  'Share Project',
  'Inspector: Open Brief Tab',
  'Inspector: Open Questions Tab',
  'Inspector: Open Acceptance Criteria Tab',
  'Inspector: Open Unlocks Tab',
  'Toggle Inspector',
] as const;

const BRIEF_DRAFT = 'Draft brief text that is not saved yet.';

/** Open the palette with Ctrl+K and optionally type a query into it. */
async function openPalette(page: Page, query = ''): Promise<void> {
  await page.keyboard.press('Control+k');
  const palette = page.locator('.pm-command-palette');
  await expect(palette).toBeVisible();
  if (query.length > 0) {
    await page.locator('.pm-command-palette__input').fill(query);
  }
}

/**
 * Run the palette action whose label is `label`. The palette input is filled
 * with the label first so the wanted action ranks at the top.
 */
async function runPaletteAction(page: Page, label: string): Promise<void> {
  await openPalette(page);
  await page.locator('.pm-command-palette__input').fill(label);
  const item = page.locator('.pm-command-palette__item', { hasText: label }).first();
  await expect(item).toBeVisible();
  await item.click();
  await expect(page.locator('.pm-command-palette')).not.toBeVisible();
}

/** Open the Inspector on the focused outline row. */
async function openInspector(page: Page): Promise<void> {
  await page.keyboard.press('Control+e');
  await expect(page.getByTestId('node-inspector')).toBeVisible();
}

/**
 * Type an unsaved Brief draft on the focused node. Opening the Inspector by
 * click (rather than by key, which would steal focus from wherever the draft
 * lives) leaves the editor focused once its Edit button has been pressed.
 */
async function openBriefEditor(page: Page): Promise<void> {
  const inspector = page.getByTestId('node-inspector');
  if (await inspector.isVisible()) {
    // Already open: bring the node's Brief editor up directly.
    const editButton = inspector.getByRole('button', { name: 'Edit', exact: true });
    if (await editButton.isVisible()) await editButton.click();
    return;
  }
  await page.getByRole('button', { name: /^Open brief for / }).first().click();
  await expect(inspector).toBeVisible();
  const editButton = inspector.getByRole('button', { name: 'Edit', exact: true });
  if (await editButton.isVisible()) await editButton.click();
}

/**
 * Hold SetNodeBodyText saves in flight. Opening the palette blurs the Brief
 * editor, whose blur commits the draft; holding the write keeps the draft
 * observably unsaved so the palette commands hit the unsaved-draft guard.
 */
async function holdBriefSaves(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const queuePath = '/src/application/command-queue/command-queue-orchestrator.ts';
    const { CommandQueueOrchestrator } = await import(queuePath);
    const prototype = CommandQueueOrchestrator.prototype;
    const original = prototype.dispatchCommand;
    prototype.dispatchCommand = async function (this: unknown, command: { type: string; commandId: string; projectId: string; protocolVersion: number }) {
      if (command.type !== 'SetNodeBodyText') return original.call(this, command);
      return new Promise(() => {});
    };
  });
}

/**
 * Fail the CreateProject command dispatch itself, as a rejected command would.
 * Everything else — including queries and other commands — keeps running.
 */
async function rejectCreateProjectDispatch(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const queuePath = '/src/application/command-queue/command-queue-orchestrator.ts';
    const { CommandQueueOrchestrator } = await import(queuePath);
    const prototype = CommandQueueOrchestrator.prototype;
    const original = prototype.dispatchCommand;
    prototype.dispatchCommand = async function (this: unknown, command: { type: string }) {
      if (command.type !== 'CreateProject') return original.call(this, command);
      throw new Error('command rejected');
    };
  });
}

/**
 * Reject exactly one workspace overview read, then let every later read
 * through: the palette's refresh fails while the background refresh the
 * `projects` effect fires afterwards can succeed.
 */
async function rejectNextWorkspaceOverviewRead(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const clientPath = '/src/adapters/persistence/repository-worker.client.ts';
    const { RepositoryWorkerClient } = await import(clientPath);
    const prototype = RepositoryWorkerClient.prototype;
    const original = prototype.queryWorkspaceOverview;
    let remaining = 1;
    prototype.queryWorkspaceOverview = async function (this: unknown) {
      if (remaining > 0) {
        remaining -= 1;
        throw new Error('overview read failed');
      }
      return original.call(this);
    };
  });
}

test.describe('Ctrl+K command palette: navigation, theme and project commands', () => {
  test('lists every navigation command and finds the theme toggle and portable export by keyword', async ({ page }) => {
    await openFirstProjectOutline(page);

    await openPalette(page);
    for (const label of [...NEW_LABELS, 'Open Forecast']) {
      await expect(
        page.locator('.pm-command-palette__item', { hasText: label }).first(),
      ).toBeVisible();
    }

    const input = page.locator('.pm-command-palette__input');
    await input.fill('pmapp');
    await expect(
      page.locator('.pm-command-palette__item', { hasText: 'Export Project' }).first(),
    ).toBeVisible();

    await input.fill('dark');
    await expect(
      page.locator('.pm-command-palette__item', { hasText: 'Toggle Light/Dark Theme' }).first(),
    ).toBeVisible();
  });

  test('New Project from an open project lands on the workspace overview with the new project focused', async ({ page }) => {
    await openFirstProjectOutline(page);
    const previousRowCount = await page.locator('input.pm-outline-row__title-input').count();
    expect(previousRowCount).toBeGreaterThan(0);

    await runPaletteAction(page, 'New Project');

    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
    const renameInput = page.getByRole('textbox', { name: 'Project name' }).first();
    await expect(renameInput).toBeVisible();
    await expect(renameInput).toBeFocused();
    // The previous project's outline is no longer on screen.
    await expect(page.locator('input.pm-outline-row__title-input')).toHaveCount(0);
  });

  // Regression: a rejected CreateProject must leave the current view exactly
  // as it was and report the existing creation-failure message.
  test('a rejected New Project leaves the current view and reports that creation failed', async ({ page }) => {
    await openFirstProjectOutline(page);
    const previousRowCount = await page.locator('input.pm-outline-row__title-input').count();
    expect(previousRowCount).toBeGreaterThan(0);

    await rejectCreateProjectDispatch(page);
    await runPaletteAction(page, 'New Project');

    await expect(page.locator('.pm-status-line-session')).toHaveText(
      'The project could not be created. Your existing projects are unchanged.',
    );
    await expect(page.locator('input.pm-outline-row__title-input')).toHaveCount(previousRowCount);
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeHidden();
  });

  // Regression: the project is committed by the dispatch, so an overview read
  // failure afterwards must not blank the view the user was in, must not claim
  // creation failed, and must still reconcile the committed project.
  test('an overview read failure after a committed New Project keeps the current view and reports the refresh failure', async ({ page }) => {
    await openFirstProjectOutline(page);
    const previousRowCount = await page.locator('input.pm-outline-row__title-input').count();
    expect(previousRowCount).toBeGreaterThan(0);

    await rejectNextWorkspaceOverviewRead(page);
    await runPaletteAction(page, 'New Project');

    const status = page.locator('.pm-status-line-session');
    await expect(status).toHaveText(
      'The project was created, but the workspace could not be refreshed. Open Workspace Overview or reload to view and rename it.',
    );
    await expect(status).not.toContainText('could not be created');
    await expect(status).not.toContainText('unchanged');

    // The previous project's view is still on screen: no blank overview, no
    // rename control for a project the user cannot see.
    await expect(page.locator('input.pm-outline-row__title-input')).toHaveCount(previousRowCount);
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeHidden();

    // The committed project was reconciled into the sidebar project list and is
    // visible once the overview is opened again.
    await expect(
      page.locator('.pm-side-nav__project[aria-label="New Project"]'),
    ).toBeVisible();
    await runPaletteAction(page, 'Go to Workspace Overview');
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
    await expect(
      page.locator('.pm-project-card-name', { hasText: 'New Project' }).first(),
    ).toBeVisible();
  });

  test('a palette tab switch on a dirty Brief shows the unsaved banner instead of switching tabs', async ({ page }) => {
    await openFirstProjectOutline(page);
    await holdBriefSaves(page);
    await openBriefEditor(page);
    const editor = page.getByRole('textbox', { name: 'Node brief', exact: true });
    await expect(editor).toBeVisible();
    await editor.fill(BRIEF_DRAFT);

    // The palette input takes focus, which blurs the editor; the draft must
    // still be there afterwards, because it was never saved.
    await runPaletteAction(page, 'Inspector: Open Questions Tab');

    const inspector = page.getByTestId('node-inspector');
    const keepEditing = inspector.getByRole('button', { name: 'Keep Editing' });
    await expect(keepEditing).toBeVisible();
    await keepEditing.click();

    // The guard refused the tab switch and no save was issued behind our back.
    await expect(page.getByRole('tab', { name: 'Brief' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Brief' }).click();
    await expect(editor).toHaveValue(BRIEF_DRAFT);
  });

  test('a palette inspector close on a dirty Brief keeps the drawer open and the draft intact', async ({ page }) => {
    await openFirstProjectOutline(page);
    await holdBriefSaves(page);
    await openBriefEditor(page);
    const editor = page.getByRole('textbox', { name: 'Node brief', exact: true });
    await expect(editor).toBeVisible();
    await editor.fill(BRIEF_DRAFT);

    await runPaletteAction(page, 'Toggle Inspector');

    const inspector = page.getByTestId('node-inspector');
    await expect(inspector).toBeVisible();
    const keepEditing = inspector.getByRole('button', { name: 'Keep Editing' });
    await expect(keepEditing).toBeVisible();
    await keepEditing.click();
    await expect(inspector).toBeVisible();
    await expect(editor).toHaveValue(BRIEF_DRAFT);
  });

  test('with a clean drawer the palette switches the tab and closes the drawer', async ({ page }) => {
    await openFirstProjectOutline(page);
    await openInspector(page);

    await runPaletteAction(page, 'Inspector: Open Unlocks Tab');
    await expect(page.getByRole('tab', { name: 'Unlocks' })).toHaveAttribute('aria-selected', 'true');

    await runPaletteAction(page, 'Toggle Inspector');
    await expect(page.getByTestId('node-inspector')).toBeHidden();
  });

  test('toggling the theme alternates the applied theme even when storage throws', async ({ page }) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = function setItem(): void {
        throw new Error('storage disabled');
      };
    });
    await page.goto(PRODUCT_APP_URL);
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
    await expect(page.locator('.pm-project-card').first()).toBeVisible({ timeout: 15_000 });

    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    const first = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    expect(['light', 'dark']).toContain(first);
    await expect(
      page.locator(`.pm-theme-switch [data-theme-choice="${first}"]`),
    ).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.locator('.pm-theme-switch [data-theme-choice="system"]'),
    ).toHaveAttribute('aria-checked', 'false');

    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    const second = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    expect(['light', 'dark']).toContain(second);
    expect(second).not.toBe(first);
    await expect(
      page.locator(`.pm-theme-switch [data-theme-choice="${second}"]`),
    ).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.locator('.pm-theme-switch [data-theme-choice="system"]'),
    ).toHaveAttribute('aria-checked', 'false');
  });

  test('a stale stored theme does not stop the toggle from alternating', async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('vantage.ui.theme.v1', 'dark');
    });
    await openFirstProjectOutline(page);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
      .toBe('dark');

    // Only now make storage unwritable, so the stored value is stale from here on.
    await page.evaluate(() => {
      Storage.prototype.setItem = function setItem(): void {
        throw new Error('storage disabled');
      };
    });

    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
      .toBe('light');
    await expect(
      page.locator('.pm-theme-switch [data-theme-choice="light"]'),
    ).toHaveAttribute('aria-checked', 'true');

    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
      .toBe('dark');
  });

  test('the toggle saves the new theme when storage is writable', async ({ page }) => {
    await openFirstProjectOutline(page);
    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    const applied = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    expect(applied === 'light' || applied === 'dark').toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem('vantage.ui.theme.v1')))
      .toBe(applied);
  });

  // Regression: the workspace overview replaces the project view and unmounts
  // the drawer, so a request left in the parent would be replayed on the next
  // mount. Closing through the palette, visiting the overview, returning to the
  // outline and opening a tab must leave a drawer that stays open on that tab.
  test('a palette Inspector close is not replayed after visiting the workspace overview', async ({ page }) => {
    await openFirstProjectOutline(page);
    await openInspector(page);

    await runPaletteAction(page, 'Toggle Inspector');
    const inspector = page.getByTestId('node-inspector');
    await expect(inspector).toBeHidden();

    await runPaletteAction(page, 'Go to Workspace Overview');
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();

    // Back into the project view, where the drawer mounts again.
    await runPaletteAction(page, 'Switch to Outline View');
    await expect(page.locator('[role="tree"]')).toBeVisible();
    await page.locator('input.pm-outline-row__title-input').first().focus();

    await runPaletteAction(page, 'Inspector: Open Unlocks Tab');
    await expect(inspector).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Unlocks' })).toHaveAttribute('aria-selected', 'true');
    // The old close request must not shut the freshly opened drawer.
    await expect(inspector).toBeVisible();
  });

  test('a palette Inspector tab switch is not replayed when the drawer opens again', async ({ page }) => {
    await openFirstProjectOutline(page);
    await openInspector(page);

    await runPaletteAction(page, 'Inspector: Open Questions Tab');
    await expect(page.getByRole('tab', { name: 'Questions' })).toHaveAttribute('aria-selected', 'true');

    // Close by key, so the palette's tab request is the only request pending.
    await page.keyboard.press('Control+e');
    const inspector = page.getByTestId('node-inspector');
    await expect(inspector).toBeHidden();

    await runPaletteAction(page, 'Go to Workspace Overview');
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
    await runPaletteAction(page, 'Switch to Outline View');
    await expect(page.locator('[role="tree"]')).toBeVisible();

    // The Brief click path asks for the Brief tab; the stale Questions request
    // must not override it.
    await page.getByRole('button', { name: /^Open brief for / }).first().click();
    await expect(inspector).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Brief' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: 'Questions' })).toHaveAttribute('aria-selected', 'false');
  });

  // Regression: on a phone the side navigation — and with it ThemeSwitch —
  // only mounts when the drawer opens, which is after a palette toggle. The
  // radio must follow the applied theme, not the unwritable stored one.
  test('on a phone the theme radio matches the applied theme after the navigation opens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 640 });
    await page.addInitScript(() => {
      window.localStorage.setItem('vantage.ui.theme.v1', 'dark');
    });
    await page.goto(PRODUCT_APP_URL);
    await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
      .toBe('dark');

    // From here on the stored 'dark' is stale: writes silently fail.
    await page.evaluate(() => {
      Storage.prototype.setItem = function setItem(): void {
        throw new Error('storage disabled');
      };
    });

    // Navigation is closed, so no theme radio is mounted yet.
    await expect(page.locator('.pm-theme-switch')).toHaveCount(0);
    await runPaletteAction(page, 'Toggle Light/Dark Theme');
    await expect
      .poll(() => page.evaluate(() => document.documentElement.getAttribute('data-theme')))
      .toBe('light');

    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Menu' })).toBeVisible();
    await expect(page.locator('.pm-theme-switch [data-theme-choice="light"]')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.locator('.pm-theme-switch [data-theme-choice="system"]')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(page.locator('.pm-theme-switch [data-theme-choice="dark"]')).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });
});
