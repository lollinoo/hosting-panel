import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  getDnsProviderSettings,
  getDnsProviderSettingsPublic,
  type DatabaseClient,
} from "@hosting-panel/database";
import {
  CONTROL_PLANE_CONFIG_TOKEN,
  DATABASE_CLIENT_TOKEN,
  type ControlPlaneRuntimeConfig,
} from "../tokens.js";
import type {
  DnsRecordSyncPort,
  DnsRecordSyncResult,
  DnsRecordVerifyPortResult,
  DnsSyncPortAdapterStatus,
} from "./edge-dns-failover.service.js";
import {
  createLiveDnsProviderAdapter,
  diffSummaryIps,
  isLiveDnsFailoverProvider,
  sanitizeDnsProviderError,
  type DnsProviderHttpOptions,
} from "./providers/index.js";

export const LIVE_DNS_SYNC_OPTIONS_TOKEN = Symbol.for("hosting-panel.api.liveDnsSyncOptions");

const NON_SECRET_DNS_KEYS = new Set(["OVH_ENDPOINT"]);

function extractCredentialSecrets(credentials: Record<string, string>): string[] {
  return Object.entries(credentials)
    .filter(([key]) => !NON_SECRET_DNS_KEYS.has(key))
    .map(([, value]) => value);
}

/**
 * Live `DnsRecordSyncPort` backed by the installation-wide encrypted `dns_provider_settings` row.
 * Supports Cloudflare, Hetzner, and OVH A-record failover without ever decrypting credentials on status reads.
 */
@Injectable()
export class LiveDnsRecordSyncService implements DnsRecordSyncPort {
  readonly #pendingOvhRefreshZones = new Set<string>();

  public constructor(
    @Inject(DATABASE_CLIENT_TOKEN) private readonly dbClient: DatabaseClient,
    @Inject(CONTROL_PLANE_CONFIG_TOKEN) private readonly config: ControlPlaneRuntimeConfig,
    @Optional()
    @Inject(LIVE_DNS_SYNC_OPTIONS_TOKEN)
    private readonly options?: DnsProviderHttpOptions,
  ) {}

  public async getAdapterStatus(): Promise<DnsSyncPortAdapterStatus> {
    const publicSettings = await getDnsProviderSettingsPublic(this.dbClient.db);
    if (!publicSettings) {
      return {
        adapterMode: "unconfigured",
        provider: null,
        liveSyncReady: false,
      };
    }
    if (isLiveDnsFailoverProvider(publicSettings.provider)) {
      return {
        adapterMode: "live",
        provider: publicSettings.provider,
        liveSyncReady: true,
        providerUpdatedAt: publicSettings.updatedAt,
      };
    }
    return {
      adapterMode: "unsupported-provider",
      provider: publicSettings.provider,
      liveSyncReady: false,
    };
  }

  public async syncARecords(
    hostname: string,
    ips: readonly string[],
    ttlSeconds: number,
  ): Promise<DnsRecordSyncResult> {
    const publicSettings = await getDnsProviderSettingsPublic(this.dbClient.db);
    if (!publicSettings || !isLiveDnsFailoverProvider(publicSettings.provider)) {
      return { skipped: true };
    }

    const settings = await getDnsProviderSettings(this.dbClient.db, this.#masterKey());
    if (!settings || !isLiveDnsFailoverProvider(settings.provider)) {
      return { skipped: true };
    }

    const secretValues = extractCredentialSecrets(settings.credentials);
    try {
      const adapter = createLiveDnsProviderAdapter(
        settings.provider,
        settings.credentials,
        this.#adapterOptions(),
      );
      const output = await adapter.syncARecords(hostname, ips, ttlSeconds);
      return { providerRecordIds: output.providerRecordIds };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line preserve-caught-error -- intentionally drop raw cause so unsanitized provider secrets cannot leak
      throw new Error(sanitizeDnsProviderError(rawMessage, secretValues));
    }
  }

  public async verifyARecords(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<DnsRecordVerifyPortResult> {
    const publicSettings = await getDnsProviderSettingsPublic(this.dbClient.db);
    if (!publicSettings) {
      return {
        adapterMode: "unconfigured",
        status: "unconfigured",
        provider: null,
        verified: false,
        inSync: false,
        zoneName: null,
        remoteIps: [],
        diff: {
          toCreate: [...desiredIps],
          toUpdate: [],
          toDelete: [],
          unchanged: [],
        },
        error: null,
      };
    }
    if (!isLiveDnsFailoverProvider(publicSettings.provider)) {
      return {
        adapterMode: "unsupported-provider",
        status: "unsupported-provider",
        provider: publicSettings.provider,
        verified: false,
        inSync: false,
        zoneName: null,
        remoteIps: [],
        diff: {
          toCreate: [...desiredIps],
          toUpdate: [],
          toDelete: [],
          unchanged: [],
        },
        error: null,
      };
    }

    let secretValues: string[] = [];
    try {
      const settings = await getDnsProviderSettings(this.dbClient.db, this.#masterKey());
      if (!settings) {
        return {
          adapterMode: "unconfigured",
          status: "unconfigured",
          provider: null,
          verified: false,
          inSync: false,
          zoneName: null,
          remoteIps: [],
          diff: {
            toCreate: [...desiredIps],
            toUpdate: [],
            toDelete: [],
            unchanged: [],
          },
          error: null,
        };
      }
      if (!isLiveDnsFailoverProvider(settings.provider)) {
        return {
          adapterMode: "unsupported-provider",
          status: "unsupported-provider",
          provider: settings.provider,
          verified: false,
          inSync: false,
          zoneName: null,
          remoteIps: [],
          diff: {
            toCreate: [...desiredIps],
            toUpdate: [],
            toDelete: [],
            unchanged: [],
          },
          error: null,
        };
      }

      secretValues = extractCredentialSecrets(settings.credentials);
      const adapter = createLiveDnsProviderAdapter(
        settings.provider,
        settings.credentials,
        this.#adapterOptions(),
      );
      const out = await adapter.verifyARecords(hostname, desiredIps, ttlSeconds);
      const summary = diffSummaryIps(out.diff);
      return {
        adapterMode: "live",
        status: "connected",
        provider: settings.provider,
        verified: true,
        inSync: out.inSync,
        zoneName: out.zoneName,
        remoteIps: [...out.remoteIps],
        diff: {
          toCreate: summary.toCreate,
          toUpdate: summary.toUpdate,
          toDelete: summary.toDelete,
          unchanged: summary.unchanged,
        },
        error: null,
      };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        adapterMode: "live",
        status: "error",
        provider: publicSettings.provider,
        verified: false,
        inSync: false,
        zoneName: null,
        remoteIps: [],
        diff: {
          toCreate: [],
          toUpdate: [],
          toDelete: [],
          unchanged: [],
        },
        error: sanitizeDnsProviderError(rawMessage, secretValues),
      };
    }
  }

  #adapterOptions(): DnsProviderHttpOptions {
    return {
      ...this.options,
      pendingOvhRefreshZones: this.options?.pendingOvhRefreshZones ?? this.#pendingOvhRefreshZones,
    };
  }

  #masterKey(): string {
    return this.config.secretsMasterKey.toString("hex");
  }
}
