// `node scripts/build-web.mjs <staging|production>` — the hosted web app
// built against one sync service (Cloudflare Pages build command). Plain
// `npm run build` / `npm start` stay the local-only web build. Only this
// hosted build carries the demo hostnames and the analytics tokens.
import { spawnSync } from 'node:child_process';
import { applyCollabTarget } from './collab-targets.mjs';
import { loadHostedConfig } from './hosted-config.mjs';

const target = process.argv[2];
if (!target) {
  console.error('usage: node scripts/build-web.mjs <staging|production>');
  process.exit(64);
}
applyCollabTarget(target, 'web');
const hosted = loadHostedConfig();
process.env.VANTAGE_HOSTED_WEB = '1';
process.env.VANTAGE_DEMO_HOSTS = hosted.demoHosts.join(',');
process.env.VANTAGE_ANALYTICS_TOKEN = hosted.analyticsToken;
process.env.VANTAGE_POSTHOG_KEY = hosted.posthogKey;
console.log(`[web] hosted extras: ${hosted.demoHosts.length} demo host(s), analytics ${hosted.analyticsToken ? 'on' : 'off'}, PostHog ${hosted.posthogKey ? 'on' : 'off'}`);
const result = spawnSync('npx', ['vite', 'build', '--mode', 'production'], { stdio: 'inherit', shell: true, env: process.env });
process.exit(result.status ?? 1);
