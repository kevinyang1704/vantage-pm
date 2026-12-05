import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Phone-width read-only shared-link coverage (mobile browser release).
 *
 * Opt-in and separate from `playwright.mobile.config.ts` on purpose: this suite
 * needs a collaboration-flag app build plus a real local `pmapp-server`, which
 * the default mobile run must not pay for (a Rust build + service). It mirrors
 * `playwright.collab.config.ts` — same stack, fresh throwaway data directory per
 * run — and adds the phone device model plus the `tests/mobile/collab`
 * directory, so the mobile shell and the viewer's lack of authoring actions are
 * asserted together.
 *
 * Run it with `npm run test:e2e:mobile:collab`.
 */
const appPort = process.env.PMAPP_COLLAB_APP_PORT ?? '5297';
const serverPort = process.env.PMAPP_COLLAB_SERVER_PORT ?? '8797';
process.env.PMAPP_COLLAB_APP_URL ??= `http://127.0.0.1:${appPort}`;
process.env.PMAPP_COLLAB_SERVICE_URL ??= `http://127.0.0.1:${serverPort}`;
const dataDir =
  process.env.PMAPP_COLLAB_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'pmapp-collab-mobile-'));
const env = {
  ...process.env,
  PMAPP_COLLAB_APP_PORT: appPort,
  PMAPP_COLLAB_SERVER_PORT: serverPort,
  PMAPP_DATA_DIR: dataDir,
} as Record<string, string>;

export default defineConfig({
  testDir: './tests/mobile/collab',
  outputDir: 'test-results/mobile-collab',
  workers: 1,
  retries: process.env.CI ? 2 : 0,
  forbidOnly: Boolean(process.env.CI),
  // Two contexts, a real server and a share/join/approve round trip.
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report/mobile-collab', open: 'never' }],
    ['junit', { outputFile: 'test-results/mobile-collab/results.xml' }],
  ],
  use: {
    actionTimeout: 20_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      // A large phone in portrait — the shape the shared link is most likely to
      // be opened in (a message tapped on a phone).
      name: 'phone-412',
      use: {
        browserName: 'chromium',
        channel: 'chrome',
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2.625,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: [
    {
      command: 'node scripts/dev-collaboration.mjs server',
      url: `http://127.0.0.1:${serverPort}/healthz`,
      env,
      reuseExistingServer: false,
      timeout: 600_000,
    },
    {
      command: 'node scripts/dev-collaboration.mjs app',
      url: `http://127.0.0.1:${appPort}`,
      env,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
