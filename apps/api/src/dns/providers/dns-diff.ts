import { isIPv4 } from "node:net";
import { STRICT_RFC_HOSTNAME_REGEX, isPublicRoutableIpv4 } from "@hosting-panel/contracts";
import type { DnsARecordDiff, ProviderARecord } from "./types.js";

const SAFE_PROVIDER_RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

export function compareLex(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareByIpThenId(left: ProviderARecord, right: ProviderARecord): number {
  return compareLex(left.ip, right.ip) || compareLex(left.id, right.id);
}

function needsRecordUpdate(
  record: ProviderARecord,
  ttlSeconds: number,
  requireUnproxied: boolean,
): boolean {
  return record.ttl !== ttlSeconds || (requireUnproxied && record.proxied === true);
}

export function sortedUniqueIps(records: readonly { readonly ip: string }[]): string[] {
  return [...new Set(records.map((record) => record.ip))].sort(compareLex);
}

export function normalizeDnsName(raw: string): string {
  return raw.trim().replace(/\.+$/, "").toLowerCase();
}

/**
 * Validates that a provider-supplied zone or record identifier contains only safe path characters
 * (`[A-Za-z0-9_-]{1,128}`), rejecting `.`, `..`, slashes, whitespace, and control characters.
 */
export function assertSafeProviderResourceId(rawId: unknown, label: string): string {
  const candidate =
    typeof rawId === "number"
      ? Number.isSafeInteger(rawId) && rawId > 0
        ? String(rawId)
        : null
      : typeof rawId === "string"
        ? rawId.trim()
        : null;

  if (candidate === null || !SAFE_PROVIDER_RESOURCE_ID_REGEX.test(candidate)) {
    throw new Error(`Invalid ${label}: expected a safe identifier matching [A-Za-z0-9_-]{1,128}.`);
  }

  return candidate;
}

/**
 * Normalizes a DNS hostname (trimmed, trailing dots stripped, lowercased) and validates it
 * against `STRICT_RFC_HOSTNAME_REGEX`.
 */
export function normalizeDnsHostname(hostname: string): string {
  const normalized = normalizeDnsName(hostname);
  if (!STRICT_RFC_HOSTNAME_REGEX.test(normalized)) {
    throw new Error("DNS hostname is not a valid RFC hostname.");
  }
  return normalized;
}

/**
 * Returns candidate DNS zone suffixes from most specific to least specific, stopping at 2 labels
 * (for example, `a.b.example.co.uk` -> `["a.b.example.co.uk", "b.example.co.uk", "example.co.uk", "co.uk"]`).
 */
export function candidateZoneNames(hostname: string): string[] {
  const normalized = normalizeDnsHostname(hostname);
  const labels = normalized.split(".");
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (let index = 0; index <= labels.length - 2; index += 1) {
    const suffix = labels.slice(index).join(".");
    if (!seen.has(suffix)) {
      seen.add(suffix);
      candidates.push(suffix);
    }
  }

  return candidates;
}

/**
 * Computes a deterministic diff between desired public IPv4 A records and the provider's remote records.
 * Duplicate remote records for the same desired IP keep the best match (preferring one already in sync,
 * then lowest `id` lexicographically) and schedule extras for deletion.
 */
export function computeARecordDiff(
  desiredIps: readonly string[],
  ttlSeconds: number,
  remoteRecords: readonly ProviderARecord[],
  options?: { readonly requireUnproxied?: boolean },
): DnsARecordDiff {
  const requireUnproxied = options?.requireUnproxied === true;
  const desiredSet = new Set<string>();

  for (const rawIp of desiredIps) {
    const ip = rawIp.trim();
    if (!isIPv4(ip) || !isPublicRoutableIpv4(ip)) {
      const displayIp = ip.length > 0 ? ip.slice(0, 64) : "(empty)";
      throw new Error(`Desired DNS A-record IP must be a canonical public IPv4 address: ${displayIp}`);
    }
    desiredSet.add(ip);
  }

  const remoteByIp = new Map<string, ProviderARecord[]>();
  for (const record of remoteRecords) {
    const normalizedIp = record.ip.trim();
    const normalizedRecord: ProviderARecord =
      record.ip === normalizedIp ? record : { ...record, ip: normalizedIp };
    const existing = remoteByIp.get(normalizedIp);
    if (existing) {
      existing.push(normalizedRecord);
    } else {
      remoteByIp.set(normalizedIp, [normalizedRecord]);
    }
  }

  const sortedDesired = [...desiredSet].sort(compareLex);
  const toCreate: string[] = [];
  const toUpdate: ProviderARecord[] = [];
  const toDelete: ProviderARecord[] = [];
  const unchanged: ProviderARecord[] = [];

  for (const ip of sortedDesired) {
    const matches = remoteByIp.get(ip);
    if (!matches || matches.length === 0) {
      toCreate.push(ip);
      continue;
    }

    // Prefer keeping a record that already satisfies TTL/proxy state to avoid needless write calls.
    const sortedMatches = [...matches].sort((left, right) => {
      const leftNeedsUpdate = needsRecordUpdate(left, ttlSeconds, requireUnproxied) ? 1 : 0;
      const rightNeedsUpdate = needsRecordUpdate(right, ttlSeconds, requireUnproxied) ? 1 : 0;
      if (leftNeedsUpdate !== rightNeedsUpdate) {
        return leftNeedsUpdate - rightNeedsUpdate;
      }
      return compareLex(left.id, right.id);
    });

    const chosen = sortedMatches[0];
    if (chosen !== undefined) {
      if (needsRecordUpdate(chosen, ttlSeconds, requireUnproxied)) {
        toUpdate.push(chosen);
      } else {
        unchanged.push(chosen);
      }
    }

    for (let index = 1; index < sortedMatches.length; index += 1) {
      const duplicate = sortedMatches[index];
      if (duplicate !== undefined) {
        toDelete.push(duplicate);
      }
    }
  }

  for (const [ip, records] of remoteByIp.entries()) {
    if (!desiredSet.has(ip)) {
      toDelete.push(...records);
    }
  }

  toUpdate.sort(compareByIpThenId);
  toDelete.sort(compareByIpThenId);
  unchanged.sort(compareByIpThenId);

  return {
    toCreate,
    toUpdate,
    toDelete,
    unchanged,
  };
}

/**
 * Summarizes an A-record diff as unique sorted IP lists and whether remote state is converged.
 */
export function diffSummaryIps(diff: DnsARecordDiff): {
  readonly toCreate: string[];
  readonly toUpdate: string[];
  readonly toDelete: string[];
  readonly unchanged: string[];
  readonly inSync: boolean;
} {
  return {
    toCreate: [...new Set(diff.toCreate)].sort(compareLex),
    toUpdate: sortedUniqueIps(diff.toUpdate),
    toDelete: sortedUniqueIps(diff.toDelete),
    unchanged: sortedUniqueIps(diff.unchanged),
    inSync:
      diff.toCreate.length === 0 &&
      diff.toUpdate.length === 0 &&
      diff.toDelete.length === 0,
  };
}
