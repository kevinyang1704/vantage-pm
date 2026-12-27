/**
 * Unexpected-request denylist Playwright fixture (Story 1.5 Task 7, AC5).
 * Fails the test if any network request targets a non-same-origin destination.
 *
 * V1 has no backend, no remote fonts, no telemetry, no authored-data transport
 * (AD-15). Any cross-origin request during a product-app test run is a violation.
 *
 * Merge this into tests/support/fixtures/index.ts alongside the existing
 * networkErrorMonitor fixture.
 */

import { test as base } from '@playwright/test';
import { CLOUDFLARE_DEMO_BEACON_SRC } from '../../../src/adapters/ui/onboarding/demo-tour-preference';
import { POSTHOG_CONNECT_ORIGINS } from '../../../src/app/hosted-analytics-csp';
import { loadHostedConfig } from '../../../scripts/hosted-config.mjs';

/** Hosted demo hostnames (VANTAGE_DEMO_HOSTS or deploy/hosted.json); empty locally. */
const DEMO_HOSTNAMES = loadHostedConfig().demoHosts;

export type UnexpectedRequestDenylistFixture = {
  /** No extra API — the fixture auto-fails on cross-origin requests. */
};

/** The single RUM event the hosted demo's analytics beacon posts. */
const DEMO_ANALYTICS_RUM_ENDPOINT = 'https://cloudflareinsights.com/cdn-cgi/rum';

export const unexpectedRequestDenylistFixture = base.extend<UnexpectedRequestDenylistFixture>({
  page: async ({ page }, use) => {
    const violations: string[] = [];

    page.on('request', (request) => {
      // Allow requests during initial navigation (page.url() is about:blank)
      if (page.url() === 'about:blank') {
        return;
      }

      const requestOrigin = new URL(request.url()).origin;
      const pageOrigin = new URL(page.url()).origin;

      // Allow same-origin requests and blob:/data: URLs
      if (request.url().startsWith('blob:') || request.url().startsWith('data:')) {
        return;
      }

      // The hosted demo is the one product surface that loads anything
      // cross-origin: `demo-tour-preference.ts` injects the Cloudflare Web
      // Analytics beacon on the hosted demo hostnames, and only there. The beacon
      // pulls its script and posts one RUM event. A suite run against such a
      // hostname (BASE_URL = the deployed app) must not read that as an AD-15
      // violation; any other cross-origin request still fails.
      const pageHost = new URL(page.url()).hostname;
      const onDemoHostname = DEMO_HOSTNAMES.includes(pageHost);
      const isDemoAnalytics =
        request.url().startsWith(CLOUDFLARE_DEMO_BEACON_SRC) ||
        request.url().startsWith(DEMO_ANALYTICS_RUM_ENDPOINT) ||
        // PostHog, once a project has been created (hosted-product-analytics.ts).
        POSTHOG_CONNECT_ORIGINS.some((origin) => requestOrigin === origin);
      if (onDemoHostname && isDemoAnalytics) {
        return;
      }

      if (requestOrigin !== pageOrigin) {
        violations.push(
          `Cross-origin request: ${request.method} ${request.url()} (origin: ${requestOrigin}, page: ${pageOrigin})`,
        );
      }
    });

    await use(page);

    if (violations.length > 0) {
      throw new Error(
        `Unexpected cross-origin requests detected (AD-15 violation):\n${violations.join('\n')}`,
      );
    }
  },
});
