import type { LiveDnsFailoverProvider } from "@hosting-panel/contracts";
import { LIVE_DNS_FAILOVER_PROVIDERS } from "@hosting-panel/contracts";
import { createCloudflareDnsAdapter } from "./cloudflare-adapter.js";
import { createHetznerDnsAdapter } from "./hetzner-adapter.js";
import { createOvhDnsAdapter } from "./ovh-adapter.js";
import type { DnsProviderAdapter, DnsProviderHttpOptions } from "./types.js";

export * from "./types.js";
export * from "./dns-diff.js";
export * from "./dns-provider-http.js";
export * from "./cloudflare-adapter.js";
export * from "./hetzner-adapter.js";
export * from "./ovh-adapter.js";

const LIVE_PROVIDER_SET = new Set<string>(LIVE_DNS_FAILOVER_PROVIDERS);

/**
 * Type guard checking whether a DNS provider identifier supports live Edge A-record failover sync.
 */
export function isLiveDnsFailoverProvider(
  provider: string | null | undefined,
): provider is LiveDnsFailoverProvider {
  return typeof provider === "string" && LIVE_PROVIDER_SET.has(provider);
}

/**
 * Instantiates the live DNS provider adapter for Cloudflare, Hetzner, or OVH.
 */
export function createLiveDnsProviderAdapter(
  provider: LiveDnsFailoverProvider,
  credentials: Record<string, string>,
  options?: DnsProviderHttpOptions,
): DnsProviderAdapter {
  switch (provider) {
    case "cloudflare":
      return createCloudflareDnsAdapter(credentials, options);
    case "hetzner":
      return createHetznerDnsAdapter(credentials, options);
    case "ovh":
      return createOvhDnsAdapter(credentials, options);
  }
}
