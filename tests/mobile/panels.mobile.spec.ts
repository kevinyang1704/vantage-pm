/**
 * Phone panels and overlays (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md step 2)
 * plus the cancel path of the core workflow.
 *
 * Dense panels become full-width phone panels with a reachable close action and
 * commit/cancel actions that stay reachable. The inspector's phone behaviour
 * (full width, close, focus return) is covered in `core-workflow.mobile.spec.ts`
 * together with the edit it inspects; this file covers a dialog reached through
 * the navigation drawer and an explicit cancel.
 */

import { expect, test } from '../support/fixtures';
import {
  expectNoPageOverflow,
  menuButton,
  navDrawer,
  openFirstProjectOutlineOnPhone,
  openMobileApp,
  openNavDrawer,
} from '../support/helpers/mobile-navigation';

test.describe('mobile panels', () => {
  test('@phone the export preview is a full-width panel whose actions are reachable', async ({ page }) => {
    await openFirstProjectOutlineOnPhone(page);

    const drawer = await openNavDrawer(page);
    await drawer.getByRole('button', { name: 'Export document…' }).click();
    // The drawer is a destination picker: it closes behind the panel it opened.
    await expect(navDrawer(page)).toHaveCount(0);

    const dialog = page.getByRole('dialog', { name: /export/i });
    await expect(dialog).toBeVisible();
    const viewport = page.viewportSize() ?? { width: 390, height: 844 };
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.abs((box?.width ?? 0) - viewport.width)).toBeLessThanOrEqual(2);

    // Commit and cancel stay reachable, inside the viewport.
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    await expect(cancel).toBeVisible();
    const cancelBox = await cancel.boundingBox();
    expect(cancelBox).not.toBeNull();
    expect((cancelBox?.y ?? 0) + (cancelBox?.height ?? 0)).toBeLessThanOrEqual(viewport.height + 1);
    await expect(dialog.getByTestId('export-confirm')).toBeVisible();

    await cancel.click();
    await expect(dialog).toHaveCount(0);
    await expectNoPageOverflow(page);
  });

  test('@phone cancelling a rename leaves the original name intact', async ({ page }) => {
    await openMobileApp(page);

    // Read the workspace name from the real navigation inside the drawer.
    const drawer = await openNavDrawer(page);
    const workspaceControl = drawer.locator('.pm-side-nav__workspace-control');
    const originalLabel = await workspaceControl.getAttribute('aria-label');
    expect(originalLabel).toBeTruthy();
    const workspaceName = (originalLabel ?? '').replace(/^Workspace: /, '').split('.')[0] ?? '';

    await workspaceControl.click();
    await drawer.getByRole('menuitem', { name: /^Rename/ }).click();
    await expect(navDrawer(page)).toHaveCount(0);

    const dialog = page.locator('.pm-ws-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox').fill('A name that should be discarded');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // The header and the navigation still carry the original name.
    await expect(page.locator('.pm-mobile-header__title')).toHaveText(workspaceName);
    const reopened = await openNavDrawer(page);
    await expect(reopened.locator('.pm-side-nav__workspace-control')).toHaveAttribute(
      'aria-label',
      originalLabel ?? '',
    );
    await menuButton(page).press('Escape');
    await expect(navDrawer(page)).toHaveCount(0);
    await expectNoPageOverflow(page);
  });
});
