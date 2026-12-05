import { describe, expect, it } from 'vitest';
import {
  CLOUDFLARE_DEMO_BEACON_SRC,
  cloudflareBeaconConfig,
  createDemoTourPreference,
  DEMO_HOSTNAMES,
  DEMO_TOUR_SEEN_KEY,
  HOSTED_ANALYTICS_TOKEN,
  installHostedDemoAnalytics,
  isDemoTourEligible,
  isHostedDemoAnalyticsEligible,
} from './demo-tour-preference';

// Stand-ins for what the hosted build is given (scripts/hosted-config.mjs).
const HOSTED = { demoHosts: ['app.demo.example', 'preview.demo.example'], analyticsToken: 'test-token' };

describe('demo tour eligibility and browser preference', () => {
  it.each([
    ['app.demo.example', '', false, true],
    ['app.demo.example.evil.example', '', false, false],
    ['app.demo.example', '', true, false],
    ['preview.demo.example', '', false, true],
    ['preview.demo.example.evil.example', '', false, false],
    ['preview.demo.example', '', true, false],
    ['localhost', '?demo=1', false, true],
    ['127.0.0.1', '?demo=1', false, true],
    ['[::1]', '?demo=1', false, true],
    ['localhost', '', false, false],
    ['localhost', '?demo=0', false, false],
    ['example.com', '?demo=1', false, false],
  ])('scopes %s%s, native=%s', (hostname, search, native, eligible) => {
    expect(isDemoTourEligible({ hostname, search }, native, HOSTED)).toBe(eligible);
  });

  it('has no demo hostnames or token outside the hosted build', () => {
    expect(DEMO_HOSTNAMES).toEqual([]);
    expect(HOSTED_ANALYTICS_TOKEN).toBe('');
    expect(isDemoTourEligible({ hostname: 'app.demo.example', search: '' }, false)).toBe(false);
    expect(isDemoTourEligible({ hostname: 'localhost', search: '?demo=1' }, false)).toBe(true);
  });

  it('persists dismissal for a new page preference instance', () => {
    const data = new Map<string, string>();
    const storage = () => ({ getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } });
    const preference = createDemoTourPreference(storage);
    expect(preference.hasSeen()).toBe(false);
    preference.markSeen();
    expect(data.get(DEMO_TOUR_SEEN_KEY)).toBe('1');
    expect(createDemoTourPreference(storage).hasSeen()).toBe(true);
  });

  it('retains session dismissal when reading the storage property throws', () => {
    const preference = createDemoTourPreference(() => { throw new Error('Storage denied'); });
    expect(preference.hasSeen()).toBe(false);
    expect(() => preference.markSeen()).not.toThrow();
    expect(preference.hasSeen()).toBe(true);
  });

  it('retains session dismissal when writing fails', () => {
    const preference = createDemoTourPreference(() => ({ getItem: () => null, setItem: () => { throw new Error('Quota'); } }));
    preference.markSeen();
    expect(preference.hasSeen()).toBe(true);
  });
});

describe('hosted demo Cloudflare analytics', () => {
  it.each([
    ['app.demo.example', false, true],
    ['preview.demo.example', false, true],
    ['app.demo.example', true, false],
    ['preview.demo.example', true, false],
    ['app.demo.example.evil.example', false, false],
    ['localhost', false, false],
    ['127.0.0.1', false, false],
    ['example.com', false, false],
  ])('analytics eligibility for %s, native=%s', (hostname, native, expected) => {
    expect(isHostedDemoAnalyticsEligible({ hostname }, native, HOSTED)).toBe(expected);
  });

  it('keeps local ?demo=1 preview eligible for the tour without sending analytics', () => {
    const localPreview = { hostname: 'localhost', search: '?demo=1' };
    expect(isDemoTourEligible(localPreview, false, HOSTED)).toBe(true);
    expect(isHostedDemoAnalyticsEligible(localPreview, false, HOSTED)).toBe(false);
  });

  it('sends no analytics on a demo host when the build has no token', () => {
    expect(isHostedDemoAnalyticsEligible({ hostname: 'app.demo.example' }, false, { ...HOSTED, analyticsToken: '' })).toBe(false);
    expect(isHostedDemoAnalyticsEligible({ hostname: 'app.demo.example' }, false)).toBe(false);
  });

  function createFakeDocument() {
    interface FakeScript {
      defer: boolean;
      crossOrigin: string | null;
      src: string;
      attributes: Record<string, string>;
      setAttribute(name: string, value: string): void;
    }
    const appended: FakeScript[] = [];
    const doc = {
      head: {
        appendChild(node: FakeScript) {
          appended.push(node);
          return node;
        },
      },
      createElement(_tagName: 'script'): FakeScript {
        const attributes: Record<string, string> = {};
        return {
          defer: false,
          crossOrigin: null,
          src: '',
          attributes,
          setAttribute(name: string, value: string) {
            attributes[name] = value;
          },
        };
      },
      querySelector(selectors: string) {
        if (selectors === 'script[data-cf-beacon]') {
          return appended.find((s) => 'data-cf-beacon' in s.attributes) ?? null;
        }
        return null;
      },
    };
    return { doc, appended };
  }

  it('installs the Cloudflare beacon once on hosted demo domains with COEP-safe CORS mode', () => {
    const { doc, appended } = createFakeDocument();

    expect(installHostedDemoAnalytics(doc, { hostname: 'app.demo.example' }, false, HOSTED)).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0].defer).toBe(true);
    expect(appended[0].crossOrigin).toBe('anonymous');
    expect(appended[0].src).toBe(CLOUDFLARE_DEMO_BEACON_SRC);
    expect(appended[0].attributes['data-cf-beacon']).toBe(cloudflareBeaconConfig('test-token'));

    // Idempotent on repeat calls
    expect(installHostedDemoAnalytics(doc, { hostname: 'app.demo.example' }, false, HOSTED)).toBe(false);
    expect(appended).toHaveLength(1);
  });

  it('installs nothing on localhost, 127.0.0.1, or native builds', () => {
    for (const [hostname, native] of [
      ['localhost', false],
      ['127.0.0.1', false],
      ['app.demo.example', true],
    ] as const) {
      const { doc, appended } = createFakeDocument();
      expect(installHostedDemoAnalytics(doc, { hostname }, native, HOSTED)).toBe(false);
      expect(appended).toHaveLength(0);
    }
  });
});
