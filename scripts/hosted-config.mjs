// Hosted-deployment settings: the sync service origins, the hosted demo
// hostnames, the web analytics token and the PostHog project token. Each comes from its VANTAGE_* env var
// first, then from the private `deploy/hosted.json`. With neither (a plain
// local checkout or the public export) every value is empty, and the app
// builds local-only: no sync service, no demo hostnames, no analytics.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOSTED_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'hosted.json');

function readHostedFile() {
  if (!existsSync(HOSTED_FILE)) return {};
  try {
    return JSON.parse(readFileSync(HOSTED_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`deploy/hosted.json is not valid JSON: ${error.message}`);
  }
}

/** Split a comma-separated host list, dropping blanks. */
export function parseHostList(raw) {
  return String(raw ?? '').split(',').map((host) => host.trim()).filter(Boolean);
}

/** The resolved hosted settings; env vars win over the private file. */
export function loadHostedConfig(env = process.env) {
  const file = readHostedFile();
  const pick = (key, fallback) => (env[key] && env[key].trim()) || fallback || '';
  return Object.freeze({
    syncOrigins: Object.freeze({
      staging: pick('VANTAGE_SYNC_STAGING_ORIGIN', file.syncOrigins?.staging),
      production: pick('VANTAGE_SYNC_PRODUCTION_ORIGIN', file.syncOrigins?.production),
    }),
    demoHosts: Object.freeze(env.VANTAGE_DEMO_HOSTS ? parseHostList(env.VANTAGE_DEMO_HOSTS) : [...(file.demoHosts ?? [])]),
    analyticsToken: pick('VANTAGE_ANALYTICS_TOKEN', file.analyticsToken),
    posthogKey: pick('VANTAGE_POSTHOG_KEY', file.posthogKey),
  });
}
