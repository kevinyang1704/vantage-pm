/**
 * The hosted web build's analytics allowance. Local builds keep the baseline
 * CSP; only a build given an analytics token (scripts/build-web.mjs) admits
 * the Cloudflare Web Analytics script and its RUM endpoint. Pure so the build
 * and tests share one definition.
 */

export const ANALYTICS_SCRIPT_ORIGIN = 'https://static.cloudflareinsights.com';
export const ANALYTICS_CONNECT_ORIGIN = 'https://cloudflareinsights.com';

function addSource(csp: string, directive: string, source: string): string {
  let found = false;
  const out = csp.split(';').map((part) => {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${directive} `)) return part;
    found = true;
    const sources = new Set(trimmed.slice(directive.length + 1).split(/\s+/).filter(Boolean));
    sources.add(source);
    return `${part.match(/^\s*/)?.[0] ?? ''}${directive} ${[...sources].join(' ')}`;
  });
  if (!found) throw new Error(`CSP has no ${directive} directive`);
  return out.join(';');
}

/** Add the analytics script and RUM origins to a CSP string. */
export function withHostedAnalyticsCsp(csp: string): string {
  return addSource(addSource(csp, 'script-src', ANALYTICS_SCRIPT_ORIGIN), 'connect-src', ANALYTICS_CONNECT_ORIGIN);
}

/** Rewrite the `<meta http-equiv="Content-Security-Policy">` in an HTML page. */
export function injectHostedAnalyticsCsp(html: string): string {
  const pattern = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i;
  const match = pattern.exec(html);
  if (!match) throw new Error('index.html has no Content-Security-Policy meta tag');
  return html.replace(pattern, `${match[1]}${withHostedAnalyticsCsp(match[2])}${match[3]}`);
}
