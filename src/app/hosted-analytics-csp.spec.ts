import { describe, expect, it } from 'vitest';
import { injectHostedAnalyticsCsp, injectPostHogCsp, withHostedAnalyticsCsp, withPostHogCsp } from './hosted-analytics-csp';

const BASE = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' blob:; img-src 'self'";

describe('hosted analytics CSP', () => {
  it('adds the analytics script and RUM origins and nothing else', () => {
    expect(withHostedAnalyticsCsp(BASE)).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; connect-src 'self' blob: https://cloudflareinsights.com; img-src 'self'",
    );
  });

  it('is idempotent', () => {
    const once = withHostedAnalyticsCsp(BASE);
    expect(withHostedAnalyticsCsp(once)).toBe(once);
  });

  it('rewrites only the CSP meta tag', () => {
    const html = `<head><meta http-equiv="Content-Security-Policy" content="${BASE}"></head>`;
    expect(injectHostedAnalyticsCsp(html)).toContain('https://cloudflareinsights.com');
    expect(() => injectHostedAnalyticsCsp('<head></head>')).toThrow();
  });

  it('lets PostHog receive data but not serve scripts', () => {
    const csp = withPostHogCsp(BASE);
    expect(csp).toContain("connect-src 'self' blob: https://us.i.posthog.com https://us-assets.i.posthog.com;");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(withPostHogCsp(csp)).toBe(csp);
    expect(() => injectPostHogCsp('<head></head>')).toThrow();
  });

  it('keeps the shipped index.html free of analytics origins', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('index.html', 'utf8')).not.toMatch(/cloudflareinsights|posthog/);
  });
});
