import { createHash } from "node:crypto";
import {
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

export const OVH_API_BASE_URLS = {
  "ovh-eu": "https://eu.api.ovh.com/1.0",
  "ovh-ca": "https://ca.api.ovh.com/1.0",
  "ovh-us": "https://api.us.ovhcloud.com/1.0",
} as const;

const OVH_MIN_TTL_SECONDS = 60;
const MAX_OVH_A_RECORDS = 100;
const OVH_RECORD_FETCH_CONCURRENCY = 5;
const MAX_PENDING_OVH_REFRESH_ZONES = 256;

export type OvhEndpoint = keyof typeof OVH_API_BASE_URLS;

interface OvhZoneRecord {
  readonly id?: unknown;
  readonly fieldType?: unknown;
  readonly subDomain?: unknown;
  readonly target?: unknown;
  readonly ttl?: unknown;
}

interface OvhCreateRecordResponse {
  readonly id?: unknown;
}

function isOvhEndpoint(value: string): value is OvhEndpoint {
  return Object.prototype.hasOwnProperty.call(OVH_API_BASE_URLS, value);
}

function requireCredential(credentials: Record<string, string>, envName: string): string {
  const value = credentials[envName]?.trim() ?? "";
  if (value.length === 0) {
    throw new Error(`Missing required OVH DNS credential: ${envName}.`);
  }
  return value;
}

function isPositiveSafeRecordId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Computes the OVH APIv1 request signature (`$1$<sha1-hex>`) for a signed request.
 * SHA-1 is strictly mandated by the external OVH APIv1 specification (not used for local password/secret hashing).
 */
export function computeOvhSignature(input: {
  readonly applicationSecret: string;
  readonly consumerKey: string;
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly timestamp: number;
}): string {
  const payload = `${input.applicationSecret}+${input.consumerKey}+${input.method}+${input.url}+${input.body}+${String(input.timestamp)}`;
  return `$1$${createHash("sha1").update(payload, "utf8").digest("hex")}`;
}

/**
 * Creates a live OVH APIv1 DNS provider adapter supporting `ovh-eu`, `ovh-ca`, and `ovh-us`.
 * Syncs clock drift once via `GET /auth/time`, enforces create-before-delete ordering on A-record
 * changes, and refreshes the zone only when mutations occurred.
 */
export function createOvhDnsAdapter(
  credentials: Record<string, string>,
  options?: DnsProviderHttpOptions,
): DnsProviderAdapter {
  const endpointRaw = credentials.OVH_ENDPOINT?.trim() ?? "";
  if (!isOvhEndpoint(endpointRaw)) {
    throw new Error("Invalid or missing OVH_ENDPOINT. Expected one of: ovh-eu, ovh-ca, ovh-us.");
  }

  const applicationKey = requireCredential(credentials, "OVH_APPLICATION_KEY");
  const applicationSecret = requireCredential(credentials, "OVH_APPLICATION_SECRET");
  const consumerKey = requireCredential(credentials, "OVH_CONSUMER_KEY");

  const baseUrl = OVH_API_BASE_URLS[endpointRaw];
  const nowMs = options?.nowMs ?? Date.now;
  const pendingOvhRefreshZones = options?.pendingOvhRefreshZones ?? new Set<string>();
  const secretValues: readonly string[] = [applicationSecret, consumerKey, applicationKey];

  let driftSecondsPromise: Promise<number> | null = null;

  function markPendingRefresh(zoneName: string): void {
    if (pendingOvhRefreshZones.has(zoneName)) {
      return;
    }
    if (pendingOvhRefreshZones.size >= MAX_PENDING_OVH_REFRESH_ZONES) {
      const oldest = pendingOvhRefreshZones.values().next().value;
      if (oldest !== undefined) {
        pendingOvhRefreshZones.delete(oldest);
      }
    }
    pendingOvhRefreshZones.add(zoneName);
  }

  function getClockDriftSeconds(): Promise<number> {
    if (driftSecondsPromise === null) {
      driftSecondsPromise = (async () => {
        const response = await dnsProviderJsonRequest<unknown>({
          url: `${baseUrl}/auth/time`,
          method: "GET",
          headers: { Accept: "application/json" },
          secretValues,
          options,
        });
        if (typeof response.data === "number" && Number.isInteger(response.data)) {
          return response.data - Math.floor(nowMs() / 1000);
        }
        return 0;
      })().catch((err: unknown) => {
        // Clear the cached promise so a transient /auth/time failure can retry on the next call.
        driftSecondsPromise = null;
        throw err;
      });
    }
    return driftSecondsPromise;
  }

  async function signedRequest<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    bodyObj?: unknown,
  ): Promise<T> {
    const driftSeconds = await getClockDriftSeconds();
    const url = `${baseUrl}${path}`;
    const body = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
    const timestamp = Math.floor(nowMs() / 1000) + driftSeconds;
    const signature = computeOvhSignature({
      applicationSecret,
      consumerKey,
      method,
      url,
      body,
      timestamp,
    });

    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Ovh-Application": applicationKey,
      "X-Ovh-Consumer": consumerKey,
      "X-Ovh-Timestamp": String(timestamp),
      "X-Ovh-Signature": signature,
    };
    if (body.length > 0) {
      headers["Content-Type"] = "application/json";
    }

    const response = await dnsProviderJsonRequest<T>({
      url,
      method,
      headers,
      body: body.length > 0 ? body : undefined,
      secretValues: [...secretValues, signature],
      options,
    });
    return response.data;
  }

  async function resolveZoneAndSubDomain(
    hostname: string,
  ): Promise<{ readonly zoneName: string; readonly subDomain: string }> {
    const normalizedHostname = normalizeDnsHostname(hostname);
    const rawZones = await signedRequest<unknown>("GET", "/domain/zone");
    if (!Array.isArray(rawZones)) {
      throw new Error("OVH DNS API returned an invalid zone list.");
    }

    let matchedZone = "";
    for (const rawZone of rawZones) {
      if (typeof rawZone !== "string") {
        continue;
      }
      const zone = normalizeDnsName(rawZone);
      if (zone.length === 0) {
        continue;
      }
      const matches =
        normalizedHostname === zone || normalizedHostname.endsWith(`.${zone}`);
      if (matches && zone.length > matchedZone.length) {
        matchedZone = zone;
      }
    }

    if (matchedZone.length === 0) {
      throw new Error("No OVH DNS zone found for hostname.");
    }

    const subDomain =
      normalizedHostname === matchedZone
        ? ""
        : normalizedHostname.slice(0, -(matchedZone.length + 1));

    return { zoneName: matchedZone, subDomain };
  }

  async function listExistingARecords(
    zoneName: string,
    subDomain: string,
  ): Promise<ProviderARecord[]> {
    const encodedZone = encodeURIComponent(zoneName);
    const rawIds = await signedRequest<unknown>(
      "GET",
      `/domain/zone/${encodedZone}/record?fieldType=A&subDomain=${encodeURIComponent(subDomain)}`,
    );
    if (!Array.isArray(rawIds)) {
      throw new Error("OVH DNS API returned an invalid record ID list.");
    }

    const seenIds = new Set<number>();
    const uniqueIds: number[] = [];

    for (const rawId of rawIds) {
      if (!isPositiveSafeRecordId(rawId)) {
        throw new Error("OVH DNS API returned an invalid record ID.");
      }
      if (seenIds.has(rawId)) {
        continue;
      }
      seenIds.add(rawId);
      uniqueIds.push(rawId);
    }

    if (uniqueIds.length > MAX_OVH_A_RECORDS) {
      throw new Error(
        sanitizeDnsProviderError(
          `OVH DNS API returned ${String(uniqueIds.length)} A record IDs (max ${String(MAX_OVH_A_RECORDS)} supported).`,
          secretValues,
        ),
      );
    }

    // OVH returns all zone A record IDs when subDomain="" (apex), so fetch with bounded concurrency and strictly filter subDomain.
    const fetched = new Array<ProviderARecord | null>(uniqueIds.length).fill(null);
    let nextIndex = 0;

    async function fetchWorker(): Promise<void> {
      while (true) {
        const index = nextIndex;
        if (index >= uniqueIds.length) {
          return;
        }
        nextIndex += 1;
        const recordId = uniqueIds[index];
        if (recordId === undefined) {
          continue;
        }

        const rec = await signedRequest<unknown>(
          "GET",
          `/domain/zone/${encodedZone}/record/${encodeURIComponent(String(recordId))}`,
        );
        if (typeof rec !== "object" || rec === null) {
          throw new Error("OVH DNS API returned an invalid record payload.");
        }

        const candidate = rec as OvhZoneRecord;
        const recSubDomain =
          typeof candidate.subDomain === "string"
            ? candidate.subDomain.trim().toLowerCase()
            : "";
        if (candidate.fieldType !== "A" || recSubDomain !== subDomain) {
          continue;
        }

        const ttl = Number(candidate.ttl);
        if (
          !isPositiveSafeRecordId(candidate.id) ||
          typeof candidate.target !== "string" ||
          !Number.isFinite(ttl)
        ) {
          throw new Error("OVH DNS API returned a malformed A record.");
        }

        fetched[index] = {
          id: String(candidate.id),
          ip: candidate.target.trim(),
          ttl,
        };
      }
    }

    const workerCount = Math.min(OVH_RECORD_FETCH_CONCURRENCY, uniqueIds.length);
    await Promise.all(Array.from({ length: workerCount }, () => fetchWorker()));

    return fetched.filter((record): record is ProviderARecord => record !== null);
  }

  return {
    provider: "ovh",
    async presentAcmeTxt(hostname, value) {
      const { zoneName, subDomain } = await resolveZoneAndSubDomain(hostname);
      const path = `/domain/zone/${encodeURIComponent(zoneName)}`;
      const created = await signedRequest<OvhCreateRecordResponse>("POST", `${path}/record`, {
        fieldType: "TXT", target: JSON.stringify(value), ttl: OVH_MIN_TTL_SECONDS,
        subDomain: subDomain ? `_acme-challenge.${subDomain}` : "_acme-challenge",
      });
      if (!isPositiveSafeRecordId(created?.id)) throw new Error("Missing OVH TXT record ID.");
      const cleanup = async () => {
        await signedRequest("DELETE", `${path}/record/${String(created.id)}`);
        await signedRequest("POST", `${path}/refresh`);
      };
      try {
        await signedRequest("POST", `${path}/refresh`);
      } catch (error) {
        await cleanup().catch(() => undefined);
        throw error;
      }
      return cleanup;
    },

    async verifyARecords(
      hostname: string,
      desiredIps: readonly string[],
      ttlSeconds: number,
    ): Promise<ProviderVerifyOutput> {
      // OVH API v1 accepts ttl=0 (zone default) or ttl>=60; values 1..59 fail validation.
      const effectiveTtl = Math.max(OVH_MIN_TTL_SECONDS, ttlSeconds);
      const { zoneName, subDomain } = await resolveZoneAndSubDomain(hostname);
      const remoteRecords = await listExistingARecords(zoneName, subDomain);
      const diff = computeARecordDiff(desiredIps, effectiveTtl, remoteRecords);
      const remoteIps = sortedUniqueIps(remoteRecords);
      const inSync = diffSummaryIps(diff).inSync && !pendingOvhRefreshZones.has(zoneName);

      return {
        zoneName,
        remoteIps,
        diff,
        inSync,
      };
    },

    async syncARecords(
      hostname: string,
      desiredIps: readonly string[],
      ttlSeconds: number,
    ): Promise<ProviderSyncOutput> {
      // OVH API v1 accepts ttl=0 (zone default) or ttl>=60; values 1..59 fail validation.
      const effectiveTtl = Math.max(OVH_MIN_TTL_SECONDS, ttlSeconds);
      const { zoneName, subDomain } = await resolveZoneAndSubDomain(hostname);
      const remoteRecords = await listExistingARecords(zoneName, subDomain);
      const diff = computeARecordDiff(desiredIps, effectiveTtl, remoteRecords);
      const encodedZone = encodeURIComponent(zoneName);

      const providerRecordIds: Record<string, string> = {};
      for (const record of diff.unchanged) {
        providerRecordIds[record.ip] = record.id;
      }

      let mutatedCount = 0;

      // Create replacements before updating or deleting so the hostname stays resolvable during failover.
      try {
        for (const ip of diff.toCreate) {
          const created = await signedRequest<unknown>(
            "POST",
            `/domain/zone/${encodedZone}/record`,
            {
              fieldType: "A",
              subDomain,
              target: ip,
              ttl: effectiveTtl,
            },
          );
          mutatedCount += 1;
          if (typeof created !== "object" || created === null) {
            throw new Error("OVH DNS API did not return a valid record after creating an A record.");
          }
          const createdId = (created as OvhCreateRecordResponse).id;
          if (!isPositiveSafeRecordId(createdId)) {
            throw new Error("OVH DNS API did not return a record ID after creating an A record.");
          }
          providerRecordIds[ip] = String(createdId);
        }

        for (const rec of diff.toUpdate) {
          await signedRequest<unknown>(
            "PUT",
            `/domain/zone/${encodedZone}/record/${encodeURIComponent(rec.id)}`,
            {
              subDomain,
              target: rec.ip,
              ttl: effectiveTtl,
            },
          );
          mutatedCount += 1;
          providerRecordIds[rec.ip] = rec.id;
        }

        for (const rec of diff.toDelete) {
          await signedRequest<unknown>(
            "DELETE",
            `/domain/zone/${encodedZone}/record/${encodeURIComponent(rec.id)}`,
          );
          mutatedCount += 1;
        }
      } catch (err: unknown) {
        if (mutatedCount > 0) {
          markPendingRefresh(zoneName);
          try {
            await signedRequest<unknown>("POST", `/domain/zone/${encodedZone}/refresh`);
            pendingOvhRefreshZones.delete(zoneName);
          } catch {
            // Leave zoneName pending so a subsequent sync retries /refresh even when the diff is empty.
          }
        }
        throw err;
      }

      if (mutatedCount > 0 || pendingOvhRefreshZones.has(zoneName)) {
        markPendingRefresh(zoneName);
        await signedRequest<unknown>("POST", `/domain/zone/${encodedZone}/refresh`);
        pendingOvhRefreshZones.delete(zoneName);
      }

      return {
        zoneName,
        providerRecordIds,
        diff,
      };
    },
  };
}
