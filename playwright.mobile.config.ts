import { defineConfig } from '@playwright/test';

/**
 * Mobile browser suite (docs/MOBILE-BROWSER-IMPLEMENTATION-PLAN.md, step 5).
 *
 * Standalone rather than a spread of `playwright.config.ts` on purpose:
 *   - the base config's `testIgnore` (perf/evidence gating) and its
 *     `baseURL` (the Phase-0 qualification harness) are both wrong here;
 *   - it publishes `BASE_URL` from its own product port so a mobile run never
 *     reuses a dev server that is already serving the desktop suite.
 *
 * Every device below is Chromium-based with `channel: 'chrome'`: CI installs
 * only Chrome (`ci.yml`), so an iPhone/WebKit project would be un-runnable
 * there. `isMobile` + `hasTouch` reproduce the phone input model (coarse
 * pointer, touch events, no hover) which is what the layout is gated on.
 *
 * Artifacts go under `test-results/mobile/` and `playwright-report/mobile/` so
 * a mobile run cannot overwrite the desktop run's JUnit file — `check-test-
 * quality.mjs` reads `test-results/results.xml` for the per-test budget.
 */

const isCI = Boolean(process.env.CI);
const mobilePort = process.env.PMAPP_E2E_MOBILE_PORT ?? '5199';
const baseURL = process.env.BASE_URL ?? `http://127.0.0.1:${mobilePort}`;
// Published before any worker or spec module loads: specs capture BASE_URL at
// module-import time.
process.env.BASE_URL = baseURL;

/**
 * The plan's width matrix, as device projects.
 *
 * The breakpoint is width-based, so a landscape phone (844 x 390 here) is
 * above 768 CSS px and gets the *desktop* shell, exactly as the plan requires
 * ("Keep the desktop shell at 768 px and above"). Its `@phone` assertions are
 * therefore filtered out with `grep`; it still runs the width-independent
 * `@shell` layout checks, which is what "verify phone landscape" comes down to
 * at that width.
 */
const PHONE_PROJECTS = [
  // The narrowest supported phone.
  { name: 'phone-320', viewport: { width: 320, height: 568 }, deviceScaleFactor: 2 },
  // The reference phone for the plan's screenshots.
  { name: 'phone-390', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 },
  // A large phone.
  { name: 'phone-430', viewport: { width: 430, height: 932 }, deviceScaleFactor: 3 },
  // Landscape: shorter than it is wide, so it stays on the desktop shell. The
  // assertion here is that the shell still fits 390 CSS px of height.
  { name: 'phone-landscape', viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, grep: /@shell/ },
];

/** The two tablet widths the plan keeps on the desktop shell. */
const TABLET_PROJECTS = [
  { name: 'tablet-768', viewport: { width: 768, height: 1024 }, deviceScaleFactor: 2, grep: /@shell/ },
  { name: 'tablet-1024', viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, grep: /@shell/ },
];

export default defineConfig({
  testDir: './tests/mobile',
  // Reference screenshots are opt-in, matching the repository's evidence
  // convention (PMAPP_EVIDENCE for epic-24): never `test.skip`, always a
  // config-level ignore.
  //
  // A remote target (PMAPP_MOBILE_REMOTE=1, `BASE_URL` pointing at a deployed
  // preview) has no loopback origin, and the demo project plus the first-visit
  // tour are gated on the product's own hostnames
  // (`isDemoTourEligible`), so those two specs cannot run there. They are the
  // only ones excluded — everything else is host-independent.
  testIgnore: [
    // The shared-link viewer specs need the collaboration stack (a Rust
    // `pmapp-server` plus a collaboration-flag app build). Opt-in only:
    // `npm run test:e2e:mobile:collab` runs them through
    // `playwright.mobile-collab.config.ts`.
    '**/collab/**',
    ...(process.env.PMAPP_MOBILE_EVIDENCE ? [] : ['**/mobile-evidence.spec.ts']),
    ...(process.env.PMAPP_MOBILE_REMOTE
      ? ['**/onboarding.mobile.spec.ts', '**/mobile-evidence.spec.ts']
      : []),
  ],
  outputDir: 'test-results/mobile',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  // One worker until destructive-state sharding is designed (tests/AGENTS.md).
  workers: 1,
  // Phone layout work boots a browser SQLite database per test; the desktop
  // budget of 60s is tight once the drawer, inspector and reload paths run.
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report/mobile', open: 'never' }],
    ['junit', { outputFile: 'test-results/mobile/results.xml' }],
  ],
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'retain-on-failure-and-retries',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  // Verifying a deployed build (the plan's preview step) points BASE_URL at it
  // and sets PMAPP_MOBILE_REMOTE=1: there is no local server to start.
  webServer: process.env.PMAPP_MOBILE_REMOTE
    ? undefined
    : [
        {
          command: `npm run dev -- --port ${mobilePort}`,
          url: baseURL,
          reuseExistingServer: !isCI,
          timeout: 120_000,
        },
      ],
  projects: [
    ...PHONE_PROJECTS.map((project) => ({
      name: project.name,
      ...('grep' in project ? { grep: project.grep } : {}),
      use: {
        browserName: 'chromium' as const,
        channel: 'chrome',
        viewport: project.viewport,
        deviceScaleFactor: project.deviceScaleFactor,
        isMobile: true,
        hasTouch: true,
      },
    })),
    ...TABLET_PROJECTS.map((project) => ({
      name: project.name,
      // Tablet widths stay on the desktop shell, so only the width-independent
      // layout assertions apply. Titles are tagged `@shell` or `@phone`; this
      // is config-level gating, never an in-body `test.skip`.
      grep: project.grep,
      use: {
        browserName: 'chromium' as const,
        channel: 'chrome',
        viewport: project.viewport,
        deviceScaleFactor: project.deviceScaleFactor,
        isMobile: true,
        hasTouch: true,
      },
    })),
  ],
});
