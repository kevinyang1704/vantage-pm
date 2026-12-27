import { describe, expect, it, vi } from 'vitest';
import type { CapturedNetworkRequest, CaptureResult } from 'posthog-js/dist/module.no-external';
import {
  createProductAnalytics,
  isProductAnalyticsHost,
  maskReplayAttribute,
  maskReplayRequest,
  POSTHOG_CONFIG,
  PROJECT_CREATED_KEY,
  stripUrlDetails,
  TRACKING_CHOICE_KEY,
  type TrackingChoice,
} from './hosted-product-analytics';

const HOSTS = ['app.demo.example'];

function setup({ eligible = true, created = false, storageFails = false, choice = 'accepted' as TrackingChoice | null } = {}) {
  const store = new Map<string, string>();
  if (created) store.set(PROJECT_CREATED_KEY, '1');
  if (choice) store.set(TRACKING_CHOICE_KEY, choice);
  const client = { capture: vi.fn(), startSessionRecording: vi.fn(), stop: vi.fn(), resume: vi.fn() };
  const load = vi.fn(async () => client);
  const analytics = createProductAnalytics({
    eligible: () => eligible,
    storage: () => {
      if (storageFails) throw new Error('blocked');
      return { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: (key) => { store.delete(key); } };
    },
    load,
  });
  return { analytics, client, load, store };
}

describe('hosted product analytics', () => {
  it.each([
    ['app.demo.example', false, true],
    ['app.demo.example', true, false],
    ['127.0.0.1', false, false],
    ['localhost', false, false],
    ['app.demo.example.evil.example', false, false],
  ])('host %s, native=%s: %s', (hostname, native, expected) => {
    expect(isProductAnalyticsHost(hostname, native, HOSTS)).toBe(expected);
  });

  it('is off on every host in a build without demo hosts', () => {
    expect(isProductAnalyticsHost('app.demo.example', false)).toBe(false);
  });

  it('loads nothing for a visitor who has not created a project', async () => {
    const { analytics, load } = setup();
    await analytics.appOpened();
    expect(load).not.toHaveBeenCalled();
  });

  it('starts replay and sends one event when a project is created', async () => {
    const { analytics, client, store } = setup();
    await analytics.projectCreated();
    expect(client.startSessionRecording).toHaveBeenCalledOnce();
    expect(client.capture.mock.calls).toEqual([['project_created', { first_in_this_browser: true }]]);
    expect(store.get(PROJECT_CREATED_KEY)).toBe('1');
    await analytics.projectCreated();
    expect(client.capture).toHaveBeenLastCalledWith('project_created', { first_in_this_browser: false });
  });

  it('counts a return visit without starting replay', async () => {
    const { analytics, client } = setup({ created: true });
    await analytics.appOpened();
    expect(client.capture.mock.calls).toEqual([['app_opened']]);
    expect(client.startSessionRecording).not.toHaveBeenCalled();
  });

  it('does nothing when not eligible', async () => {
    const { analytics, load, store } = setup({ eligible: false, choice: null });
    await analytics.appOpened();
    await analytics.projectCreated();
    await analytics.choose('accepted');
    expect(analytics.needsChoice()).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('sends and stores nothing about projects until the visitor accepts', async () => {
    const { analytics, client, load, store } = setup({ choice: null });
    expect(analytics.needsChoice()).toBe(true);
    await analytics.projectCreated();
    expect(load).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    await analytics.choose('accepted');
    expect(client.capture.mock.calls).toEqual([['project_created', { first_in_this_browser: true }]]);
    expect(analytics.needsChoice()).toBe(false);
  });

  it('loads nothing after a rejection', async () => {
    const { analytics, load, store } = setup({ choice: null });
    await analytics.projectCreated();
    await analytics.choose('rejected');
    await analytics.projectCreated();
    await analytics.appOpened();
    expect(load).not.toHaveBeenCalled();
    expect([...store]).toEqual([[TRACKING_CHOICE_KEY, 'rejected']]);
  });

  it('stops and forgets the visitor when they change to reject, and can resume', async () => {
    const { analytics, client, store } = setup();
    await analytics.projectCreated();
    await analytics.choose('rejected');
    expect(client.stop).toHaveBeenCalledOnce();
    expect(store.has(PROJECT_CREATED_KEY)).toBe(false);
    await analytics.projectCreated();
    expect(client.capture).toHaveBeenCalledOnce();
    await analytics.choose('accepted');
    expect(client.resume).toHaveBeenCalledOnce();
    await analytics.projectCreated();
    expect(client.capture).toHaveBeenCalledTimes(2);
  });

  it('never throws when storage or loading fails', async () => {
    const blocked = setup({ storageFails: true });
    await blocked.analytics.choose('accepted');
    expect(blocked.analytics.needsChoice()).toBe(false);
    await expect(blocked.analytics.projectCreated()).resolves.toBeUndefined();
    expect(blocked.client.capture).toHaveBeenCalledOnce();
    const broken = setup();
    broken.load.mockRejectedValueOnce(new Error('offline'));
    await expect(broken.analytics.projectCreated()).resolves.toBeUndefined();
  });

  it('masks all text and inputs and keeps capture explicit', () => {
    expect(POSTHOG_CONFIG).toMatchObject({
      autocapture: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      session_recording: { maskAllInputs: true, maskTextSelector: '*' },
    });
    expect(maskReplayAttribute('aria-label', 'Secret roadmap')).toBe('*');
    expect(maskReplayAttribute('TITLE', 'Secret roadmap')).toBe('*');
    expect(maskReplayAttribute('src', 'data:image/png;base64,AAAA')).toBe('');
    expect(maskReplayAttribute('class', 'pm-row')).toBe('pm-row');
  });

  it('strips the query and hash from URL properties', () => {
    const event = {
      event: 'app_opened',
      properties: { $current_url: 'https://app.demo.example/?a=1#invite=secret', count: 2 },
      $set_once: { $initial_current_url: 'https://app.demo.example/#invite=secret' },
    } as unknown as CaptureResult;
    const cleaned = stripUrlDetails(event);
    expect(JSON.stringify(cleaned)).not.toContain('secret');
    expect(cleaned?.properties).toEqual({ $current_url: 'https://app.demo.example/', count: 2 });
    expect(stripUrlDetails(null)).toBeNull();
  });

  it('strips URLs inside replay batches and keeps the page address for playback', () => {
    const url = 'https://app.demo.example/?a=1#invite=secret';
    const event = {
      event: '$snapshot',
      properties: { $snapshot_data: [
        { type: 4, data: { href: url, width: 1280 } },
        { type: 5, data: { tag: '$recording_started', payload: { matchedUrl: url } } },
        { type: 2, data: 'compressed' },
      ] },
    } as unknown as CaptureResult;
    const text = JSON.stringify(stripUrlDetails(event));
    expect(text).not.toContain('secret');
    expect(text).toContain('"href":"https://app.demo.example/","width":1280');
    expect(maskReplayRequest({ name: url } as CapturedNetworkRequest).name).toBe('https://app.demo.example/');
  });
});
