/**
 * PostHog product analytics and session replay for the hosted web app only.
 *
 * Nothing loads or is sent until the visitor accepts tracking and creates a
 * project in this browser. From then on, each visit from this browser sends one `app_opened`, so
 * returning people can be told apart from bots and one-off visits. Replay
 * covers the rest of the page session after a project is created.
 *
 * Three things must hold before anything loads: a build that was given a
 * project token (scripts/build-web.mjs), a hosted demo hostname, and not the
 * native app. Without the token the import below is dropped at build time, so
 * local, public and desktop builds contain no PostHog code.
 *
 * Project content never leaves the device: event capture is explicit (no
 * autocapture) and replay masks all text, inputs and text-bearing attributes.
 */
import type { CapturedNetworkRequest, CaptureResult, PostHogConfig } from 'posthog-js/dist/module.no-external';
import { DEMO_HOSTNAMES } from '../adapters/ui/onboarding/demo-tour-preference';

declare const __VANTAGE_POSTHOG_KEY__: string | undefined;

/** False in local, public and desktop builds, so their bundles drop the banner too. */
export const PRODUCT_ANALYTICS_BUILD: boolean =
  typeof __VANTAGE_POSTHOG_KEY__ === 'string' && __VANTAGE_POSTHOG_KEY__ !== '';

export const POSTHOG_API_HOST = 'https://us.i.posthog.com';
/** Set once a project has been created in this browser. */
export const PROJECT_CREATED_KEY = 'vantage.analytics.project-created.v1';
/** The visitor's answer to the tracking banner. */
export const TRACKING_CHOICE_KEY = 'vantage.analytics.choice.v1';

const MASKED_ATTRIBUTES = new Set([
  'title', 'alt', 'placeholder', 'value', 'label', 'content', 'download', 'srcdoc',
  'aria-label', 'aria-description', 'aria-placeholder', 'aria-roledescription', 'aria-valuetext',
  'data-sync-label', 'data-dot', 'data-grip', 'data-hairline',
]);

/** Keep attributes that drive layout; hide those that can carry authored text or images. */
export function maskReplayAttribute(name: string, value: string): string {
  const key = name.toLowerCase();
  if (MASKED_ATTRIBUTES.has(key)) return '*';
  if ((key === 'src' || key === 'href') && /^(data|blob):/i.test(value)) return '';
  return value;
}

function stripUrl(value: string): string {
  return /^https?:\/\//i.test(value) ? value.split(/[?#]/, 1)[0] : value;
}

function stripUrlValues(record: unknown): void {
  if (typeof record !== 'object' || record === null) return;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') Reflect.set(record, key, stripUrl(value));
  }
}

/**
 * Drop the query and hash from every URL in an event: links can carry invite
 * details. Replay batches also hold URLs in their own markers.
 */
export function stripUrlDetails(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null;
  stripUrlValues(event.properties);
  stripUrlValues(event.$set);
  stripUrlValues(event.$set_once);
  const replay: unknown = event.properties?.$snapshot_data;
  if (Array.isArray(replay)) {
    for (const item of replay as { data?: { payload?: unknown } }[]) {
      stripUrlValues(item?.data);
      stripUrlValues(item?.data?.payload);
    }
  }
  return event;
}

/** The recorder also runs the page's own URL through this; dropping it would break playback. */
export function maskReplayRequest(request: CapturedNetworkRequest): CapturedNetworkRequest {
  return { ...request, name: stripUrl(request.name) };
}

export const POSTHOG_CONFIG: Partial<PostHogConfig> = {
  api_host: POSTHOG_API_HOST,
  defaults: '2026-08-30',
  persistence: 'localStorage',
  person_profiles: 'identified_only',
  // Only the explicit events in this file.
  autocapture: false,
  rageclick: false,
  capture_pageview: false,
  capture_pageleave: false,
  capture_heatmaps: false,
  capture_dead_clicks: false,
  capture_exceptions: false,
  capture_performance: false,
  disable_surveys: true,
  disable_product_tours: true,
  disable_conversations: true,
  advanced_disable_feature_flags: true,
  // The recorder ships in this app's own bundle; no remote scripts.
  disable_external_dependency_loading: true,
  // Started by hand when a project is created.
  disable_session_recording: true,
  enable_recording_console_log: false,
  session_recording: {
    maskAllInputs: true,
    maskTextSelector: '*',
    maskAttributeFn: maskReplayAttribute,
    captureJsonLd: false,
    recordHeaders: false,
    recordBody: false,
    maskCapturedNetworkRequestFn: maskReplayRequest,
  },
};

export interface ProductAnalyticsClient {
  capture(event: string, properties?: Record<string, unknown>): unknown;
  startSessionRecording(): void;
  /** Start again after `stop` in the same page. */
  resume(): void;
  /** Stop everything and forget this visitor. */
  stop(): void;
}

export interface ProductAnalyticsDeps {
  readonly eligible: () => boolean;
  readonly storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly load: () => Promise<ProductAnalyticsClient | null>;
}

export type TrackingChoice = 'accepted' | 'rejected';

export function isProductAnalyticsHost(
  hostname: string,
  native: boolean,
  demoHosts: readonly string[] = DEMO_HOSTNAMES,
): boolean {
  return !native && demoHosts.includes(hostname);
}

/** Analytics must never interrupt the app, so every failure here is swallowed. */
export function createProductAnalytics(deps: ProductAnalyticsDeps) {
  let client: Promise<ProductAnalyticsClient | null> | null = null;
  // Covers a browser that refuses storage: the answer then lasts for this page.
  let answered: TrackingChoice | null = null;
  // A project created before the visitor answered; sent only if they accept.
  let waitingProject = false;

  const connect = () => (client ??= deps.load().catch(() => null));
  const read = (key: string): string | null => {
    try { return deps.storage().getItem(key); }
    catch { return null; }
  };
  const write = (key: string, value: string | null): void => {
    try {
      if (value === null) deps.storage().removeItem(key);
      else deps.storage().setItem(key, value);
    } catch { /* see `answered` */ }
  };
  const choice = (): TrackingChoice | null => {
    if (answered) return answered;
    const stored = read(TRACKING_CHOICE_KEY);
    return stored === 'accepted' || stored === 'rejected' ? stored : null;
  };
  const allowed = () => deps.eligible() && choice() === 'accepted';

  const sendProjectCreated = async (): Promise<void> => {
    const first = read(PROJECT_CREATED_KEY) !== '1';
    write(PROJECT_CREATED_KEY, '1');
    try {
      const posthog = await connect();
      // The visitor may have changed their answer while it loaded.
      if (!posthog || !allowed()) return;
      posthog.startSessionRecording();
      posthog.capture('project_created', { first_in_this_browser: first });
    } catch { /* see above */ }
  };

  return Object.freeze({
    eligible: deps.eligible,
    /** Whether to ask: a hosted visitor who has not answered yet. */
    needsChoice: (): boolean => deps.eligible() && choice() === null,
    async choose(next: TrackingChoice): Promise<void> {
      if (!deps.eligible()) return;
      const previous = choice();
      answered = next;
      write(TRACKING_CHOICE_KEY, next);
      const created = waitingProject;
      waitingProject = false;
      try {
        if (next === 'rejected') {
          write(PROJECT_CREATED_KEY, null);
          if (client) (await client)?.stop();
          return;
        }
        if (previous === 'rejected' && client) (await client)?.resume();
      } catch { /* see above */ }
      if (created) await sendProjectCreated();
    },
    /** Once per page load: count a return visit from a browser that has created a project. */
    async appOpened(): Promise<void> {
      if (!allowed() || read(PROJECT_CREATED_KEY) !== '1') return;
      try {
        const posthog = await connect();
        if (allowed()) posthog?.capture('app_opened');
      } catch { /* see above */ }
    },
    /** A person created a project. Not called for the starter, demo or imported projects. */
    async projectCreated(): Promise<void> {
      if (allowed()) await sendProjectCreated();
      else if (deps.eligible() && choice() === null) waitingProject = true;
    },
  });
}

async function loadPostHog(): Promise<ProductAnalyticsClient | null> {
  if (typeof __VANTAGE_POSTHOG_KEY__ !== 'string' || __VANTAGE_POSTHOG_KEY__ === '') return null;
  const [{ default: posthog }] = await Promise.all([
    import('posthog-js/dist/module.no-external'),
    import('posthog-js/dist/posthog-recorder'),
  ]);
  // Everything PostHog sends, replay included, passes through `before_send`, so
  // this gate also stops recorded data that has not been sent yet.
  let sending = true;
  posthog.init(__VANTAGE_POSTHOG_KEY__, {
    ...POSTHOG_CONFIG,
    before_send: (event) => (sending ? stripUrlDetails(event) : null),
  });
  return {
    capture: (event, properties) => posthog.capture(event, properties),
    startSessionRecording: () => posthog.startSessionRecording(),
    resume: () => {
      posthog.set_config({ disable_persistence: false });
      sending = true;
    },
    stop: () => {
      sending = false;
      posthog.stopSessionRecording();
      posthog.reset(true);
      posthog.set_config({ disable_persistence: true });
      for (const store of [window.localStorage, window.sessionStorage]) {
        for (const key of Object.keys(store)) {
          if (key.startsWith('ph_') || key.startsWith('__ph_')) store.removeItem(key);
        }
      }
    },
  };
}

export function createHostedProductAnalytics(native: boolean) {
  return createProductAnalytics({
    eligible: () => PRODUCT_ANALYTICS_BUILD && isProductAnalyticsHost(window.location.hostname, native),
    storage: () => window.localStorage,
    load: loadPostHog,
  });
}
