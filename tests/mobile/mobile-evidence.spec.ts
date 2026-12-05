/**
 * Reference screenshots for the mobile browser release
 * (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md, "Automated coverage").
 *
 * Opt-in, like the repository's other evidence capture (PMAPP_EVIDENCE for the
 * Epic 24 spec): `playwright.mobile.config.ts` ignores this file unless
 * `PMAPP_MOBILE_EVIDENCE=1`, and it runs with `npm run test:e2e:mobile`.
 * The committed convention here is evidence PNGs under
 * docs/reviews/evidence/<date>-<slug>/ — this repository has no pixel
 * baselines and this spec deliberately does not introduce any.
 *
 * Synthetic data only: the fictional demo project.
 */

import { fileURLToPath } from 'node:url';
import { expect, test } from '../support/fixtures';
import {
  expectMobileView,
  MOBILE_APP_URL,
  navDrawer,
  openFirstProjectOutlineOnPhone,
  openNavDrawer,
  openOutlineDetails,
  outlineRows,
  switchMobileView,
} from '../support/helpers/mobile-navigation';

const EVIDENCE_DIR = fileURLToPath(
  new URL('../../docs/reviews/evidence/2026-11-19-mobile-browser', import.meta.url),
);

test.describe('mobile browser evidence', () => {
  test('capture the shell, Outline, inspector, Visual Tree, Gantt and Delivery Board', async ({ page }) => {
    const width = page.viewportSize()?.width ?? 390;

    await openFirstProjectOutlineOnPhone(page);
    await expect(outlineRows(page).first()).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE_DIR}/outline-${width}.png` });

    // The compact row's detail sheet, then the inspector it opens: a
    // full-width phone panel.
    const sheet = await openOutlineDetails(page, outlineRows(page).first());
    await page.screenshot({ path: `${EVIDENCE_DIR}/outline-sheet-${width}.png` });
    await sheet.getByRole('button', { name: /^Brief/ }).click();
    await expect(page.getByTestId('node-inspector')).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE_DIR}/inspector-${width}.png` });
    await page.getByRole('button', { name: 'Close inspector' }).click();
    await expect(page.getByTestId('node-inspector')).toHaveCount(0);

    await switchMobileView(page, 'visual');
    await expectMobileView(page, 'visual');
    await page.screenshot({ path: `${EVIDENCE_DIR}/visual-tree-${width}.png` });

    await switchMobileView(page, 'gantt');
    await expectMobileView(page, 'gantt');
    await page.screenshot({ path: `${EVIDENCE_DIR}/gantt-${width}.png` });

    await switchMobileView(page, 'forecast');
    await expectMobileView(page, 'forecast');
    await page.screenshot({ path: `${EVIDENCE_DIR}/delivery-board-${width}.png`, fullPage: true });

    // Navigation drawer, over whichever view is current.
    await openNavDrawer(page);
    await expect(navDrawer(page)).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE_DIR}/nav-drawer-${width}.png` });
  });

  test('capture the populated phone Forecast from the synthetic demo project', async ({ page }) => {
    const width = page.viewportSize()?.width ?? 390;

    // `?demo=1` on a local host provisions the fictional demo project, whose
    // sprint plan is configured — the only surface that exercises the phone
    // Forecast's milestones and sprints against real cards.
    await page.goto(`${MOBILE_APP_URL}/?demo=1`);
    // The tour is a modal dialog that blocks interaction; wait for it, then
    // dismiss it (tests/e2e/demo-tour.spec.ts takes the same path).
    const tour = page.getByRole('dialog', { name: 'Start with the bigger picture' });
    await expect(tour).toBeVisible({ timeout: 30_000 });
    await tour.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(tour).toHaveCount(0);

    const drawer = await openNavDrawer(page);
    await drawer.getByRole('button', { name: 'Forecast', exact: true }).click();
    // The merged test fixtures seed the Forecast surface's persisted view
    // preference to the planning list, so switch to the Delivery Board through
    // its own control rather than relying on the default.
    const toBoard = page.getByRole('button', { name: 'Delivery board', exact: true });
    await expect(toBoard.first()).toBeVisible({ timeout: 30_000 });
    await toBoard.first().click();
    await expect(page.getByRole('heading', { name: 'What ships when' })).toBeVisible({ timeout: 30_000 });
    // The shell keeps its own scroll region, so a full-page capture would
    // mostly be empty document below the fixed frame.
    await page.screenshot({ path: `${EVIDENCE_DIR}/delivery-board-populated-${width}.png` });
  });
});
