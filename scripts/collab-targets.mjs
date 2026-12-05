// The sync services a collaboration build can point at. The origins come from
// `scripts/hosted-config.mjs` (VANTAGE_SYNC_*_ORIGIN env vars, then the private
// deploy/hosted.json). Local-only builds (no target) contain no collaboration
// code at all; local file exchange works either way.
import { loadHostedConfig } from './hosted-config.mjs';

export const COLLAB_TARGETS = loadHostedConfig().syncOrigins;

/** Set the build-time collaboration variables for `name` on process.env. */
export function applyCollabTarget(name, label) {
  if (!Object.hasOwn(COLLAB_TARGETS, name)) {
    console.error(`[${label}] unknown collaboration target "${name}"; use one of: ${Object.keys(COLLAB_TARGETS).join(', ')}`);
    process.exit(64);
  }
  const origin = COLLAB_TARGETS[name];
  if (!origin) {
    const envName = `VANTAGE_SYNC_${name.toUpperCase()}_ORIGIN`;
    console.error(`[${label}] no origin configured for "${name}": set ${envName} or add it to deploy/hosted.json`);
    process.exit(64);
  }
  process.env.PMAPP_COLLABORATION = '1';
  process.env.PMAPP_COLLABORATION_ORIGIN = origin;
  console.log(`[${label}] collaboration target: ${name} -> ${origin}`);
  return origin;
}
