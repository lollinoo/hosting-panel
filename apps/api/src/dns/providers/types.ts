export interface ProviderARecord {
  readonly id: string;
  readonly ip: string;
  readonly ttl: number;
  readonly proxied?: boolean;
}

export interface DnsARecordDiff {
  readonly toCreate: readonly string[];
  readonly toUpdate: readonly ProviderARecord[];
  readonly toDelete: readonly ProviderARecord[];
  readonly unchanged: readonly ProviderARecord[];
}

export interface ProviderSyncOutput {
  readonly zoneName: string;
  readonly providerRecordIds: Record<string, string>;
  readonly diff: DnsARecordDiff;
}

export interface ProviderVerifyOutput {
  readonly zoneName: string;
  readonly remoteIps: readonly string[];
  readonly diff: DnsARecordDiff;
  readonly inSync: boolean;
}

export type DnsProviderFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface DnsProviderHttpOptions {
  readonly fetchImpl?: DnsProviderFetch;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  readonly pendingOvhRefreshZones?: Set<string>;
}

export interface DnsProviderAdapter {
  readonly provider: "cloudflare" | "hetzner" | "ovh";
  /** Return cleanup for exactly the TXT record created for this authorization. */
  presentAcmeTxt(hostname: string, value: string): Promise<() => Promise<void>>;
  syncARecords(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<ProviderSyncOutput>;
  verifyARecords(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<ProviderVerifyOutput>;
}
