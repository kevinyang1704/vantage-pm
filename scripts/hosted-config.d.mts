export interface HostedConfig {
  readonly syncOrigins: { readonly staging: string; readonly production: string };
  readonly demoHosts: readonly string[];
  readonly analyticsToken: string;
}
export function parseHostList(raw: string | undefined | null): string[];
export function loadHostedConfig(env?: Record<string, string | undefined>): HostedConfig;
