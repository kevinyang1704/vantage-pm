/**
 * First-visit tour on a phone (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md
 * step 2: "Apply the same treatment to onboarding").
 *
 * The tour's four targets live in the navigation drawer at phone width — the
 * desktop sidebar is not in the layout — so the phone shell opens that drawer
 * behind the tour for the step. Before this, every step silently degraded to a
 * centred card with no spotlight; this spec pins the spotlight to a real,
 * measured control instead.
 *
 * Synthetic data only: the fictional demo project (`?demo=1` on a loopback
 * host provisions it and opens the tour).
 */

import { expect, test } from '../support/fixtures';
import { MOBILE_APP_URL } from '../support/helpers/mobile-navigation';

const STEPS = [
  { target: 'overview', title: 'Start with the bigger picture' },
  { target: 'projects', title: 'Choose a project to explore' },
  { target: 'views', title: 'One plan, four perspectives' },
  { target: 'actions', title: 'Take the plan with you' },
] as const;

test.describe('mobile onboarding', () => {
  test('@phone every tour step spotlights a real control and the card stays on screen', async ({ page }) => {
    await page.goto(`${MOBILE_APP_URL}/?demo=1`);
    const tour = page.getByRole('dialog', { name: STEPS[0].title });
    await expect(tour).toBeVisible({ timeout: 45_000 });

    const viewport = page.viewportSize() ?? { width: 390, height: 844 };
    // The tour centres its card, with no spotlight, when a 263px card cannot be
    // placed beside the step's spotlight in the available height. That is the
    // component's deliberate fallback (it never draws an overlapping card), and
    // it can trigger on the tallest step at 320x568. The target itself must
    // always exist and be measurable — only the painted spotlight is optional.
    const expectSpotlight = viewport.width >= 390;

    for (const [index, step] of STEPS.entries()) {
      // The step's target exists in the document as a real control, not only
      // as a painted rectangle.
      const target = page.locator(`[data-demo-tour="${step.target}"]`);
      await expect(target).toHaveCount(1);
      const targetBox = await target.boundingBox();
      expect(targetBox).not.toBeNull();
      expect(targetBox?.width ?? 0).toBeGreaterThan(20);
      expect(targetBox?.height ?? 0).toBeGreaterThan(20);

      // Where there is room, the spotlight is painted over that target.
      if (expectSpotlight) {
        const spotlight = page.locator(`[data-tour-target="${step.target}"]`);
        await expect(spotlight).toBeVisible();
        const box = await spotlight.boundingBox();
        expect(box).not.toBeNull();
        expect(box?.width ?? 0).toBeGreaterThan(20);
        expect(box?.height ?? 0).toBeGreaterThan(20);
      }

      // The explanation card stays inside the viewport at every step.
      const card = page.locator('.pm-demo-tour__card');
      const cardBox = await card.boundingBox();
      expect(cardBox).not.toBeNull();
      expect(cardBox?.x ?? -1).toBeGreaterThanOrEqual(-1);
      expect(cardBox?.y ?? -1).toBeGreaterThanOrEqual(-1);
      expect((cardBox?.x ?? 0) + (cardBox?.width ?? 0)).toBeLessThanOrEqual(viewport.width + 1);
      expect((cardBox?.y ?? 0) + (cardBox?.height ?? 0)).toBeLessThanOrEqual(viewport.height + 1);

      // The step heading is announced, so the walk is verifiable step by step.
      await expect(page.getByRole('dialog').getByRole('status')).toContainText(`${index + 1} of ${STEPS.length}`);
      await expect(page.getByRole('heading', { name: step.title })).toBeVisible();

      const next = index === STEPS.length - 1 ? 'Start exploring' : 'Next';
      await page.getByRole('dialog').getByRole('button', { name: next, exact: true }).click();
    }

    // Finishing the tour leaves the app usable: no tour dialog, and the
    // navigation drawer it opened behind the tour is closed again.
    await expect(page.getByRole('dialog', { name: STEPS[0].title })).toHaveCount(0);
    await expect(page.locator('.pm-demo-tour')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Menu' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  });
});
