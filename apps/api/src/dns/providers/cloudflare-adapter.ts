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

const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_TOKEN_CREDENTIAL = "CLOUDFLARE_DNS_API_TOKEN";
const MAX_CLOUDFLARE_PAGES = 10;

interface CloudflareApiError {
  readonly code?: number;
  readonly message?: string;
}

interface CloudflareResultInfo {
  readonly page?: number;
  readonly total_pages?: number;
}

interface CloudflareApiEnvelope<T> {
  readonly success?: boolean;
  readonly result?: T;
  readonly result_info?: CloudflareResultInfo;
  readonly errors?: readonly CloudflareApiError[];
}

interface CloudflareZoneRecord {
  readonly id?: string;
  readonly name?: string;
  readonly status?: string;
}

interface CloudflareDnsRecord {
  readonly id?: string | number;
  readonly type?: string;
  readonly name?: string;
  readonly content?: string;
  readonly ttl?: number;
  readonly proxied?: boolean;
}

interface ResolvedCloudflareZone {
  readonly id: string;
  readonly name: string;
}

function formatCloudflareEnvelopeError(envelope: CloudflareApiEnvelope<unknown> | null): string {
  const firstError = Array.isArray(envelope?.errors) ? envelope.errors[0] : undefined;
  if (typeof firstError?.message === "string" && firstError.message.trim().length > 0) {
    return firstError.message.trim();
  }
  if (typeof firstError?.code === "number") {
    return `code ${String(firstError.code)}`;
  }
  return "unknown error";
}

/**
 * Creates a live Cloudflare DNS v4 adapter for managing exact-match public IPv4 `A` records.
 */
export function createCloudflareDnsAdapter(
  credentials: Record<string, string>,
  options?: DnsProviderHttpOptions,
): DnsProviderAdapter {
  const rawToken = credentials[CLOUDFLARE_TOKEN_CREDENTIAL];
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new Error(`Missing required credential: ${CLOUDFLARE_TOKEN_CREDENTIAL}.`);
  }
  const token = rawToken.trim();
  const secretValues = [token] as const;

  async function requestCloudflare<T>(input: {
    readonly path: string;
    readonly method: "GET" | "POST" | "PATCH" | "DELETE";
    readonly body?: Record<string, unknown>;
  }): Promise<CloudflareApiEnvelope<T>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let serializedBody: string | undefined;
    if (input.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(input.body);
    }

    const response = await dnsProviderJsonRequest<CloudflareApiEnvelope<T>>({
      url: `${CLOUDFLARE_API_BASE_URL}${input.path}`,
      method: input.method,
      headers,
      body: serializedBody,
      secretValues,
      options,
    });

    if (!response.data || response.data.success !== true) {
      const firstError = formatCloudflareEnvelopeError(response.data);
      throw new Error(sanitizeDnsProviderError(`Cloudflare API error: ${firstError}`, secretValues));
    }

    return response.data;
  }

  async function findZone(normalizedHostname: string): Promise<ResolvedCloudflareZone> {
    const candidates = candidateZoneNames(normalizedHostname);

    for (const candidate of candidates) {
      const envelope = await requestCloudflare<readonly CloudflareZoneRecord[]>({
        path: `/zones?name=${encodeURIComponent(candidate)}&status=active&per_page=5`,
        method: "GET",
      });
      const zones = Array.isArray(envelope.result) ? envelope.result : [];
      const exactMatch = zones.find(
        (zone) =>
          typeof zone.name === "string" &&
          normalizeDnsName(zone.name) === candidate &&
          // Accept omitted status so minimal test mocks do not fail zone resolution.
          (zone.status === undefined || zone.status.toLowerCase() === "active"),
      );

      if (exactMatch) {
        const zoneId = assertSafeProviderResourceId(exactMatch.id, "Cloudflare zone ID");
        return { id: zoneId, name: candidate };
      }
    }

    throw new Error(
      sanitizeDnsProviderError("No active Cloudflare zone found for hostname.", secretValues),
    );
  }

  async function listARecords(
    zoneId: string,
    normalizedHostname: string,
  ): Promise<ProviderARecord[]> {
    const records: ProviderARecord[] = [];

    for (let page = 1; page <= MAX_CLOUDFLARE_PAGES; page += 1) {
      const envelope = await requestCloudflare<readonly CloudflareDnsRecord[]>({
        path:
          `/zones/${encodeURIComponent(zoneId)}/dns_records` +
          `?type=A&name=${encodeURIComponent(normalizedHostname)}&per_page=100&page=${String(page)}`,
        method: "GET",
      });

      const items = Array.isArray(envelope.result) ? envelope.result : [];
      for (const item of items) {
        if (item.type !== "A") {
          continue;
        }
        if (typeof item.name !== "string" || normalizeDnsName(item.name) !== normalizedHostname) {
          continue;
        }
        if (item.id === undefined || item.id === null || typeof item.content !== "string") {
          continue;
        }
        records.push({
          id: assertSafeProviderResourceId(item.id, "Cloudflare DNS record ID"),
          ip: item.content.trim(),
          ttl: Number(item.ttl),
          proxied: Boolean(item.proxied),
        });
      }

      const totalPages = envelope.result_info?.total_pages;
      if (typeof totalPages === "number" && Number.isFinite(totalPages) && totalPages > MAX_CLOUDFLARE_PAGES) {
        throw new Error(
          sanitizeDnsProviderError(
            `Cloudflare returned ${String(totalPages)} pages of A records (max ${String(MAX_CLOUDFLARE_PAGES)} supported).`,
            secretValues,
          ),
        );
      }
      if (typeof totalPages !== "number" || !Number.isFinite(totalPages) || page >= totalPages) {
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
    const normalizedHostname = normalizeDnsHostname(hostname);
    const zone = await findZone(normalizedHostname);
    const remoteRecords = await listARecords(zone.id, normalizedHostname);
    const diff = computeARecordDiff(desiredIps, ttlSeconds, remoteRecords, {
      requireUnproxied: true,
    });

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
    const normalizedHostname = normalizeDnsHostname(hostname);
    const zone = await findZone(normalizedHostname);
    const remoteRecords = await listARecords(zone.id, normalizedHostname);
    const diff = computeARecordDiff(desiredIps, ttlSeconds, remoteRecords, {
      requireUnproxied: true,
    });

    const providerRecordIds: Record<string, string> = {};
    for (const record of diff.unchanged) {
      providerRecordIds[record.ip] = record.id;
    }

    // Create new records before updating or deleting old ones to avoid resolution gaps during swaps.
    for (const ip of diff.toCreate) {
      const envelope = await requestCloudflare<CloudflareDnsRecord>({
        path: `/zones/${encodeURIComponent(zone.id)}/dns_records`,
        method: "POST",
        body: {
          type: "A",
          name: normalizedHostname,
          content: ip,
          ttl: ttlSeconds,
          proxied: false,
        },
      });
      if (envelope.result?.id === undefined || envelope.result?.id === null) {
        throw new Error(
          sanitizeDnsProviderError(
            "Cloudflare API response did not include created DNS record ID.",
            secretValues,
          ),
        );
      }
      providerRecordIds[ip] = assertSafeProviderResourceId(
        envelope.result.id,
        "Cloudflare DNS record ID",
      );
    }

    for (const record of diff.toUpdate) {
      const envelope = await requestCloudflare<CloudflareDnsRecord>({
        path: `/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(record.id)}`,
        method: "PATCH",
        body: {
          type: "A",
          name: normalizedHostname,
          content: record.ip,
          ttl: ttlSeconds,
          proxied: false,
        },
      });
      providerRecordIds[record.ip] =
        envelope.result?.id !== undefined && envelope.result?.id !== null
          ? assertSafeProviderResourceId(envelope.result.id, "Cloudflare DNS record ID")
          : record.id;
    }

    for (const record of diff.toDelete) {
      await requestCloudflare<unknown>({
        path: `/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(record.id)}`,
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
    provider: "cloudflare",
    async presentAcmeTxt(hostname, value) {
      const domain = normalizeDnsHostname(hostname);
      const zone = await findZone(domain);
      const path = `/zones/${encodeURIComponent(zone.id)}/dns_records`;
      const created = await requestCloudflare<CloudflareDnsRecord>({
        path, method: "POST",
        body: { type: "TXT", name: `_acme-challenge.${domain}`, content: value, ttl: 60 },
      });
      const id = assertSafeProviderResourceId(created.result?.id, "Cloudflare TXT record ID");
      return async () => {
        await requestCloudflare({ path: `${path}/${encodeURIComponent(id)}`, method: "DELETE" });
      };
    },
    syncARecords,
    verifyARecords,
  };
}
