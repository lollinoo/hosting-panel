import {
  assertSafeProviderResourceId,
  candidateZoneNames,
  computeARecordDiff,
  diffSummaryIps,
  normalizeDnsHostname,
  normalizeDnsName,
  sortedUniqueIps,
} from "./dns-diff.js";
import { dnsProviderJsonRequest, sanitizeDnsProviderError } from "./dns-provider-http.js";
import type {
  DnsProviderAdapter,
  DnsProviderHttpOptions,
  ProviderARecord,
  ProviderSyncOutput,
  ProviderVerifyOutput,
} from "./types.js";

const HETZNER_DNS_API_BASE_URL = "https://dns.hetzner.com/api/v1";
const HETZNER_TOKEN_CREDENTIAL = "HETZNER_API_TOKEN";
const HETZNER_MIN_TTL_SECONDS = 60;
const MAX_HETZNER_PAGES = 10;

interface HetznerZoneRecord {
  readonly id?: string;
  readonly name?: string;
  readonly ttl?: number;
}

interface HetznerZonesResponse {
  readonly zones?: readonly HetznerZoneRecord[];
}

interface HetznerDnsRecord {
  readonly id?: string | number;
  readonly type?: string;
  readonly name?: string;
  readonly value?: string;
  readonly ttl?: number;
}

interface HetznerPaginationMeta {
  readonly page?: number;
  readonly last_page?: number;
}

interface HetznerRecordsResponse {
  readonly records?: readonly HetznerDnsRecord[];
  readonly meta?: { readonly pagination?: HetznerPaginationMeta };
}

interface HetznerRecordMutationResponse {
  readonly record?: HetznerDnsRecord;
}

interface ResolvedHetznerZone {
  readonly id: string;
  readonly name: string;
  readonly defaultTtl: number;
}

function toHetznerRelativeName(fqdn: string, zoneName: string): string {
  if (fqdn === zoneName) {
    return "@";
  }
  return fqdn.slice(0, fqdn.length - zoneName.length - 1);
}

function hetznerRecordMatchesFqdn(recordName: string, fqdn: string, zoneName: string): boolean {
  const cleaned = recordName.trim().toLowerCase();
  if (cleaned === "" || cleaned === "@") {
    return zoneName === fqdn;
  }

  const hadTrailingDot = cleaned.endsWith(".");
  const normalized = cleaned.replace(/\.+$/, "");
  if (normalized === zoneName || normalized.endsWith(`.${zoneName}`)) {
    return normalized === fqdn;
  }
  // A trailing dot denotes an absolute FQDN rather than a label relative to this zone.
  if (hadTrailingDot) {
    return normalized === fqdn;
  }
  return `${normalized}.${zoneName}` === fqdn;
}

/**
 * Creates a live Hetzner DNS v1 adapter for managing exact-match public IPv4 `A` records.
 */
export function createHetznerDnsAdapter(
  credentials: Record<string, string>,
  options?: DnsProviderHttpOptions,
): DnsProviderAdapter {
  const rawToken = credentials[HETZNER_TOKEN_CREDENTIAL];
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new Error(`Missing required credential: ${HETZNER_TOKEN_CREDENTIAL}.`);
  }
  const token = rawToken.trim();
  const secretValues = [token] as const;

  async function requestHetzner<T>(input: {
    readonly path: string;
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
    readonly body?: Record<string, unknown>;
    readonly allowNotFound?: boolean;
  }): Promise<{ readonly status: number; readonly data: T }> {
    const headers: Record<string, string> = {
      "Auth-API-Token": token,
      Accept: "application/json",
    };
    let serializedBody: string | undefined;
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(input.body);
    }

    const response = await dnsProviderJsonRequest<T>({
      url: `${HETZNER_DNS_API_BASE_URL}${input.path}`,
      method: input.method,
      headers,
      body: serializedBody,
      secretValues,
      allowNotFound: input.allowNotFound,
      options,
    });

    return { status: response.status, data: response.data };
  }

  async function findZone(normalizedHostname: string): Promise<ResolvedHetznerZone> {
    const candidates = candidateZoneNames(normalizedHostname);

    for (const candidate of candidates) {
      const response = await requestHetzner<HetznerZonesResponse | null>({
        path: `/zones?name=${encodeURIComponent(candidate)}`,
        method: "GET",
        allowNotFound: true,
      });
      if (response.status === 404) {
        continue;
      }

      const zones = Array.isArray(response.data?.zones) ? response.data.zones : [];
      const exactMatch = zones.find(
        (zone) =>
          typeof zone.name === "string" &&
          normalizeDnsName(zone.name) === candidate,
      );

      if (exactMatch) {
        const zoneId = assertSafeProviderResourceId(exactMatch.id, "Hetzner zone ID");
        return {
          id: zoneId,
          name: candidate,
          defaultTtl:
            typeof exactMatch.ttl === "number" && Number.isFinite(exactMatch.ttl)
              ? exactMatch.ttl
              : 0,
        };
      }
    }

    throw new Error(
      sanitizeDnsProviderError("No Hetzner DNS zone found for hostname.", secretValues),
    );
  }

  async function listARecords(
    zone: ResolvedHetznerZone,
    normalizedHostname: string,
  ): Promise<ProviderARecord[]> {
    const records: ProviderARecord[] = [];

    for (let page = 1; page <= MAX_HETZNER_PAGES; page += 1) {
      const response = await requestHetzner<HetznerRecordsResponse | null>({
        path: `/records?zone_id=${encodeURIComponent(zone.id)}&per_page=100&page=${String(page)}`,
        method: "GET",
      });
      const data = response.data;
      const items = Array.isArray(data?.records) ? data.records : [];
      for (const item of items) {
        if (item.type !== "A") {
          continue;
        }
        if (typeof item.name !== "string" || !hetznerRecordMatchesFqdn(item.name, normalizedHostname, zone.name)) {
          continue;
        }
        if (item.id === undefined || item.id === null || typeof item.value !== "string") {
          continue;
        }
        records.push({
          id: assertSafeProviderResourceId(item.id, "Hetzner DNS record ID"),
          ip: item.value.trim(),
          ttl: typeof item.ttl === "number" ? item.ttl : zone.defaultTtl,
        });
      }

      const lastPage = data?.meta?.pagination?.last_page;
      if (typeof lastPage === "number" && Number.isFinite(lastPage) && lastPage > MAX_HETZNER_PAGES) {
        throw new Error(
          sanitizeDnsProviderError(
            `Hetzner returned ${String(lastPage)} pages of A records (max ${String(MAX_HETZNER_PAGES)} supported).`,
            secretValues,
          ),
        );
      }
      if (typeof lastPage !== "number" || !Number.isFinite(lastPage) || page >= lastPage) {
        break;
      }
    }

    return records;
  }

  async function verifyARecords(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<ProviderVerifyOutput> {
    // Hetzner DNS API v1 rejects TTL values below 60 seconds on all plans.
    const effectiveTtl = Math.max(HETZNER_MIN_TTL_SECONDS, ttlSeconds);
    const normalizedHostname = normalizeDnsHostname(hostname);
    const zone = await findZone(normalizedHostname);
    const remoteRecords = await listARecords(zone, normalizedHostname);
    const diff = computeARecordDiff(desiredIps, effectiveTtl, remoteRecords);

    return {
      zoneName: zone.name,
      remoteIps: sortedUniqueIps(remoteRecords),
      diff,
      inSync: diffSummaryIps(diff).inSync,
    };
  }

  async function syncARecords(
    hostname: string,
    desiredIps: readonly string[],
    ttlSeconds: number,
  ): Promise<ProviderSyncOutput> {
    // Hetzner DNS API v1 rejects TTL values below 60 seconds on all plans.
    const effectiveTtl = Math.max(HETZNER_MIN_TTL_SECONDS, ttlSeconds);
    const normalizedHostname = normalizeDnsHostname(hostname);
    const zone = await findZone(normalizedHostname);
    const remoteRecords = await listARecords(zone, normalizedHostname);
    const diff = computeARecordDiff(desiredIps, effectiveTtl, remoteRecords);
    const relativeName = toHetznerRelativeName(normalizedHostname, zone.name);

    const providerRecordIds: Record<string, string> = {};
    for (const record of diff.unchanged) {
      providerRecordIds[record.ip] = record.id;
    }

    // Create new records before updating or deleting old ones to avoid resolution gaps during swaps.
    for (const ip of diff.toCreate) {
      const response = await requestHetzner<HetznerRecordMutationResponse | null>({
        path: "/records",
        method: "POST",
        body: {
          zone_id: zone.id,
          type: "A",
          name: relativeName,
          value: ip,
          ttl: effectiveTtl,
        },
      });
      if (response.data?.record?.id === undefined || response.data?.record?.id === null) {
        throw new Error(
          sanitizeDnsProviderError(
            "Hetzner DNS API response did not include created DNS record ID.",
            secretValues,
          ),
        );
      }
      providerRecordIds[ip] = assertSafeProviderResourceId(
        response.data.record.id,
        "Hetzner DNS record ID",
      );
    }

    for (const record of diff.toUpdate) {
      const response = await requestHetzner<HetznerRecordMutationResponse | null>({
        path: `/records/${encodeURIComponent(record.id)}`,
        method: "PUT",
        body: {
          zone_id: zone.id,
          type: "A",
          name: relativeName,
          value: record.ip,
          ttl: effectiveTtl,
        },
      });
      providerRecordIds[record.ip] =
        response.data?.record?.id !== undefined && response.data?.record?.id !== null
          ? assertSafeProviderResourceId(response.data.record.id, "Hetzner DNS record ID")
          : record.id;
    }

    for (const record of diff.toDelete) {
      await requestHetzner<unknown>({
        path: `/records/${encodeURIComponent(record.id)}`,
        method: "DELETE",
      });
    }

    return {
      zoneName: zone.name,
      providerRecordIds,
      diff,
    };
  }

  return {
    provider: "hetzner",
    async presentAcmeTxt(hostname, value) {
      const domain = normalizeDnsHostname(hostname);
      const zone = await findZone(domain);
      const name = toHetznerRelativeName(`_acme-challenge.${domain}`, zone.name);
      const created = await requestHetzner<HetznerRecordMutationResponse>({
        path: "/records", method: "POST",
        body: { zone_id: zone.id, name, type: "TXT", value: JSON.stringify(value), ttl: HETZNER_MIN_TTL_SECONDS },
      });
      const id = assertSafeProviderResourceId(created.data?.record?.id, "Hetzner TXT record ID");
      return async () => {
        await requestHetzner({ path: `/records/${encodeURIComponent(id)}`, method: "DELETE" });
      };
    },
    syncARecords,
    verifyARecords,
  };
}
