/**
 * Phone-width read-only shared link (mobile browser release, plan "Core
 * workflow": "read-only shared links expose no authoring actions").
 *
 * Runs against a real local `pmapp-server` and a collaboration-flag app build
 * (`playwright.mobile-collab.config.ts`), with two isolated browser contexts at
 * phone size: an owner who shares with a view-only link, and a viewer who joins
 * through it. Synthetic data only.
 *
 * Before this spec the mobile suite could not cover this state at all — the
 * default build contains no collaboration code.
 */

import { expect, type Page } from '@playwright/test';
import { collaborationTest as test, COLLAB_APP_URL } from '../../support/fixtures';

async function openApp(page: Page): Promise<void> {
  await page.goto(COLLAB_APP_URL);
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.pm-project-card').first()).toBeVisible({ timeout: 30_000 });
}

/** Opens the phone navigation drawer. */
async function openDrawer(page: Page) {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Menu' });
  await expect(drawer).toBeVisible();
  return drawer;
}

/** Phone path to the Outline: the sidebar lives in the drawer at this width. */
async function openOutline(page: Page): Promise<void> {
  const drawer = await openDrawer(page);
  await drawer.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.locator('[role="tree"]')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Menu' })).toHaveCount(0);
}

/** Opens the first compact Outline row's detail sheet. */
async function openFirstDetails(page: Page) {
  await page.locator('.pm-outline-crow').first().click();
  const sheet = page.getByRole('dialog', { name: /^Details for / });
  await expect(sheet).toBeVisible();
  return sheet;
}

/**
 * Owner shares the selected project with a view-only link and leaves the manage
 * dialog open, returning that link.
 */
async function shareAsViewOnly(owner: Page): Promise<string> {
  const drawer = await openDrawer(owner);
  await drawer.getByRole('button', { name: 'Share', exact: true }).click();
  const share = owner.getByRole('dialog', { name: /Share/ });
  await expect(share).toBeVisible();
  await share.getByLabel('Your name as teammates see it').fill('Synthetic Owner');
  await share.getByRole('button', { name: 'Share', exact: true }).click();

  const linkField = share.getByRole('textbox', { name: 'Invite link' });
  await expect(linkField).toHaveValue(/^vantage:\/\/join\?/);
  const editorLink = await linkField.inputValue();
  // Switching the role mints a new link and retires the previous one; wait for
  // that to land before reading it, or the viewer redeems a dead link.
  await share.getByLabel('Invite role').selectOption('viewer');
  await expect(share).toContainText('New view-only link. The previous link no longer works.');
  await expect(linkField).not.toHaveValue(editorLink);
  const link = await linkField.inputValue();
  await share.getByLabel('I saved the recovery link').check();
  await share.getByRole('button', { name: 'Done' }).click();

  // Manage view stays open to approve the request.
  const manageDrawer = await openDrawer(owner);
  await manageDrawer.getByRole('button', { name: 'Sharing', exact: true }).click();
  await expect(owner.getByRole('dialog', { name: /Share/ })).toBeVisible();
  return link;
}

test('a phone viewer on a read-only shared link gets the phone shell and no authoring actions', async ({
  ownerPage: owner,
  joinerPage: viewer,
}) => {
  // Owner: share as view-only, then wait for the request.
  await openApp(owner);
  await expect(owner.locator('.pm-mobile-header')).toBeVisible();
  const link = await shareAsViewOnly(owner);
  const manage = owner.getByRole('dialog', { name: /Share/ });

  // Viewer joins the same way a phone user would: through the drawer.
  await openApp(viewer);
  const joinDrawer = await openDrawer(viewer);
  await joinDrawer.getByRole('button', { name: 'Join with invite' }).click();
  const join = viewer.getByRole('dialog', { name: 'Join a shared project' });
  await expect(join).toBeVisible();
  await join.getByLabel('Invite or owner recovery link').fill(link);
  await join.getByLabel('Your name as teammates see it').fill('Synthetic Viewer');
  await join.getByRole('button', { name: 'Join', exact: true }).click();

  // Owner approves.
  await expect(manage).toContainText('Synthetic Viewer wants to join as', { timeout: 20_000 });
  await manage.getByRole('button', { name: 'Approve' }).click();
  await expect(join).toContainText('You were approved', { timeout: 20_000 });
  await join.getByRole('button', { name: 'Done' }).click();

  // The shared project opens on a phone: compact header, no sidebar in layout.
  await openOutline(viewer);
  await expect(viewer.locator('.pm-mobile-header')).toBeVisible();
  await expect(viewer.locator('nav.pm-side-nav')).toHaveCount(0);
  await expect(viewer.locator('.pm-collaboration-layer__notice')).toContainText('View only');

  // Reading is available; editing is not. In the item's detail sheet the
  // title and the type and status pickers are locked by the view-only layer,
  // and no move or creation action is offered.
  const sheet = await openFirstDetails(viewer);
  const title = sheet.getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveAttribute('readonly', '');
  await expect(title).toHaveAttribute('data-pm-view-only', 'readonly');
  await expect(sheet.getByRole('combobox', { name: 'Type' })).toBeDisabled();
  await expect(sheet.getByRole('combobox', { name: 'Status' })).toBeDisabled();
  for (const authoring of ['Add child', 'Add below', 'Move up', 'Move down', 'Indent', 'Outdent']) {
    await expect(sheet.getByRole('button', { name: authoring, exact: true })).toBeHidden();
  }
  // Inspection is still the viewer's path into a node's details.
  await sheet.getByRole('button', { name: /^Brief/ }).click();
  await expect(viewer.getByTestId('node-inspector')).toBeVisible();
  await viewer.getByRole('button', { name: 'Close inspector' }).click();
  await expect(viewer.getByTestId('node-inspector')).toHaveCount(0);

  // View switching stays usable for a viewer.
  await viewer.locator('[data-mobile-view="gantt"]').click();
  await expect(viewer.locator('.pm-gantt-view')).toBeVisible();
  const overflow = await viewer.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test('the owner keeps authoring actions at phone width', async ({ ownerPage: owner }) => {
  await openApp(owner);
  await openOutline(owner);
  await expect(owner.locator('.pm-collaboration-layer__notice')).toHaveCount(0);
  const sheet = await openFirstDetails(owner);
  await expect(sheet.getByRole('textbox', { name: 'Title' })).not.toHaveAttribute('readonly', '');
  await expect(sheet.getByRole('button', { name: 'Add child', exact: true })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Indent', exact: true })).toBeVisible();
});
