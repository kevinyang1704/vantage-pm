/** Browser-only orientation preference. Never part of authored project data. */
export const DEMO_TOUR_SEEN_KEY = 'vantage.demo-tour.v1.seen';
declare const __VANTAGE_DEMO_HOSTS__: readonly string[] | undefined;
declare const __VANTAGE_ANALYTICS_TOKEN__: string | undefined;

/**
 * The hosted demo hostnames and the analytics token are build-time settings
 * (vite.config.ts, from scripts/hosted-config.mjs). Only the hosted web build
 * sets them; local, Tauri and test builds see an empty list and no token.
 */
export const DEMO_HOSTNAMES: readonly string[] = Object.freeze(
  typeof __VANTAGE_DEMO_HOSTS__ !== 'undefined' && Array.isArray(__VANTAGE_DEMO_HOSTS__) ? [...__VANTAGE_DEMO_HOSTS__] : [],
);
export const HOSTED_ANALYTICS_TOKEN: string =
  typeof __VANTAGE_ANALYTICS_TOKEN__ === 'string' ? __VANTAGE_ANALYTICS_TOKEN__ : '';
export const CLOUDFLARE_DEMO_BEACON_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

/** What the hosted build was given; tests pass their own. */
export interface HostedDemoSettings {
  readonly demoHosts: readonly string[];
  readonly analyticsToken: string;
}

const BUILD_SETTINGS: HostedDemoSettings = Object.freeze({ demoHosts: DEMO_HOSTNAMES, analyticsToken: HOSTED_ANALYTICS_TOKEN });

/** The `data-cf-beacon` attribute value for a token. */
export function cloudflareBeaconConfig(token: string): string {
  return JSON.stringify({ token });
}

export interface HostedAnalyticsScript {
  defer: boolean;
  crossOrigin: string | null;
  src: string;
  setAttribute(name: string, value: string): void;
}

export interface HostedAnalyticsDocument<S extends HostedAnalyticsScript = HostedAnalyticsScript> {
  readonly head: { appendChild(node: S): unknown } | null;
  createElement(tagName: 'script'): S;
  querySelector(selectors: string): unknown;
}

export function isHostedDemoAnalyticsEligible(
  location: Pick<Location, 'hostname'>,
  native: boolean,
  settings: HostedDemoSettings = BUILD_SETTINGS,
): boolean {
  return !native && settings.analyticsToken.length > 0 && settings.demoHosts.includes(location.hostname);
}

/**
 * Loads Cloudflare Web Analytics (cookieless visit counts) only on the hosted
 * demo hostnames of a build that was given a token. Local builds, Playwright
 * E2E runs, and the native desktop app never phone home.
 */
export function installHostedDemoAnalytics(
  doc: HostedAnalyticsDocument<HTMLScriptElement>,
  location: Pick<Location, 'hostname'>,
  native: boolean,
  settings?: HostedDemoSettings,
): boolean;
export function installHostedDemoAnalytics<S extends HostedAnalyticsScript>(
  doc: HostedAnalyticsDocument<S>,
  location: Pick<Location, 'hostname'>,
  native: boolean,
  settings?: HostedDemoSettings,
): boolean;
export function installHostedDemoAnalytics(
  doc: HostedAnalyticsDocument<HostedAnalyticsScript>,
  location: Pick<Location, 'hostname'>,
  native: boolean,
  settings: HostedDemoSettings = BUILD_SETTINGS,
): boolean {
  if (!isHostedDemoAnalyticsEligible(location, native, settings)) return false;
  if (!doc.head || doc.querySelector('script[data-cf-beacon]')) return false;

  const script = doc.createElement('script');
  script.defer = true;
  script.crossOrigin = 'anonymous';
  script.src = CLOUDFLARE_DEMO_BEACON_SRC;
  script.setAttribute('data-cf-beacon', cloudflareBeaconConfig(settings.analyticsToken));
  doc.head.appendChild(script);
  return true;
}

export function isDemoTourEligible(
  location: Pick<Location, 'hostname' | 'search'>,
  native: boolean,
  settings: Pick<HostedDemoSettings, 'demoHosts'> = BUILD_SETTINGS,
): boolean {
  if (native) return false;
  if (settings.demoHosts.includes(location.hostname)) return true;
  return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
    && new URLSearchParams(location.search).get('demo') === '1';
}

export function createDemoTourPreference(storage: () => Pick<Storage, 'getItem' | 'setItem'>) {
  let dismissedThisSession = false;
  return Object.freeze({
    hasSeen(): boolean {
      if (dismissedThisSession) return true;
      try { return storage().getItem(DEMO_TOUR_SEEN_KEY) === '1'; }
      catch { return false; }
    },
    markSeen(): void {
      dismissedThisSession = true;
      try { storage().setItem(DEMO_TOUR_SEEN_KEY, '1'); }
      catch { /* Browser privacy settings must not interrupt the app. */ }
    },
  });
}

// The in-memory fallback survives component remounts for this page session.
export const demoTourPreference = createDemoTourPreference(() => window.localStorage);
