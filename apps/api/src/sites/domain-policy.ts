import { createHash } from "node:crypto";
import type { CertProblem, DnsStatus, SiteHostRoute } from "@hosting-panel/contracts";
import type { DomainRow } from "@hosting-panel/database";

export const SITE_DOMAINS_STEPS = [
  { key: "prepare", label: "Prepare the change" },
  { key: "update_address", label: "Update your site's address" },
  { key: "publish", label: "Publish the web addresses" },
] as const;

export interface RoutePlanOptions {
  /** Every host serves and nothing redirects: safe while WordPress switches address. */
  readonly transition?: boolean;
  /** False when the proxy has no certificate resolver: plain http only. */
  readonly acmeEnabled?: boolean;
}

/** A certificate is in the store and not expired. */
export function certificateUsable(row: DomainRow, now: Date): boolean {
  return row.certStatus === "active" && row.certExpiresAt !== null && row.certExpiresAt > now;
}

const isManual = (row: Pick<DomainRow, "certMode">): boolean => row.certMode === "manual";

const hasTls = (row: DomainRow): boolean => row.certStatus === "active" || row.certStatus === "requested";

/** The routes of a site's routed domains; non-primary names redirect to the primary. */
export function buildSiteHostRoutes(
  rows: readonly DomainRow[],
  now: Date,
  opts: RoutePlanOptions = {},
): SiteHostRoute[] {
  const acme = opts.acmeEnabled ?? true;
  const routed = rows.filter((r) => r.status === "active");
  const primary = routed.find((r) => r.isPrimary);
  const target = primary ? `${isManual(primary) || (acme && hasTls(primary)) ? "https" : "http"}://${primary.hostname}` : null;
  return routed.map((row) => {
    // A manual host serves https whatever the ACME switch or the certificate state says: no silent http fallback.
    if (isManual(row)) {
      return {
        hostname: row.hostname,
        tls: true,
        httpsRedirect: !opts.transition,
        redirectTo: opts.transition || row.isPrimary ? null : target,
        source: "manual" as const,
      };
    }
    const tls = acme && hasTls(row);
    return {
      hostname: row.hostname,
      tls,
      httpsRedirect: acme && !opts.transition && certificateUsable(row, now),
      redirectTo: opts.transition || row.isPrimary ? null : target,
      // Only dns-01 is written, so http-01 plans and their hashes stay as they were.
      ...(tls && row.certChallenge === "dns-01" ? { challenge: "dns-01" as const } : {}),
    };
  });
}

/** The address WordPress should have. Never moves an https site back to http. */
export function desiredWordpressUrl(
  rows: readonly DomainRow[],
  now: Date,
  currentUrl: string | null,
  acmeEnabled = true,
): string | null {
  const primary = rows.find((r) => r.isPrimary && r.status === "active");
  if (!primary) return null;
  const https = currentUrl?.startsWith("https://") === true || isManual(primary) || (acmeEnabled && certificateUsable(primary, now));
  return `${https ? "https" : "http"}://${primary.hostname}`;
}

export function routePlanHash(hosts: readonly SiteHostRoute[], wordpressUrl: string | null): string {
  // Fixed key order and host order: JSONB round trips reorder object keys.
  const canonical = [...hosts]
    .sort((a, b) => a.hostname.localeCompare(b.hostname))
    .map((h) =>
      h.source === "manual"
        ? [h.hostname, h.tls, h.httpsRedirect, h.redirectTo, "manual"]
        : h.challenge === "dns-01"
          ? [h.hostname, h.tls, h.httpsRedirect, h.redirectTo, "dns-01"]
          : [h.hostname, h.tls, h.httpsRedirect, h.redirectTo],
    );
  return createHash("sha256").update(JSON.stringify({ hosts: canonical, wordpressUrl })).digest("hex");
}

/** True when the site's current plan differs from the one last published. */
export function routesPending(
  rows: readonly DomainRow[],
  now: Date,
  site: { readonly appliedRoutesHash: string | null; readonly siteUrl: string | null },
  acmeEnabled = true,
): boolean {
  const hosts = buildSiteHostRoutes(rows, now, { acmeEnabled });
  if (site.appliedRoutesHash === null) return hosts.length > 0;
  return routePlanHash(hosts, desiredWordpressUrl(rows, now, site.siteUrl, acmeEnabled)) !== site.appliedRoutesHash;
}

export type DnsEvaluation = Exclude<DnsStatus, "unchecked" | "lookup_failed">;

export function evaluateDns(
  observed: { a: readonly string[]; aaaa: readonly string[] },
  serverIpv4: string,
): DnsEvaluation {
  if (observed.a.length === 0) return "not_found";
  if (observed.a.some((ip) => ip !== serverIpv4)) return "points_elsewhere";
  if (observed.aaaa.length > 0) return "ipv6_conflict";
  return "ok";
}

const MIN = 60_000;
const after = (now: Date, minutes: number): Date => new Date(now.getTime() + minutes * MIN);

/** `attempts` is the count BEFORE this failure is recorded; the caller increments afterwards. */
export function nextDnsCheckAt(now: Date, status: DnsStatus, attempts: number): Date {
  if (status === "ok") return after(now, 360);
  return after(now, [1, 2, 5, 10, 30, 60][attempts] ?? 360);
}

/** The longest wait between two certificate orders: the last step of the backoff, and the rate limit. */
export const MAX_CERT_RETRY_MS = 1440 * MIN;

/** `attempts` is the count BEFORE this failure is recorded; the caller increments afterwards. */
export function certRetryAt(now: Date, problem: CertProblem, attempts: number): Date {
  if (problem === "rate_limited") return after(now, 1440);
  return after(now, [15, 60, 180, 360][attempts] ?? 1440);
}

/**
 * The retry time a failed order gets: the later of the backoff and the time already stored, so a failure never brings a
 * retry forward. A stored time beyond the longest backoff was stamped by a clock that ran ahead, and is dropped.
 */
export function failedRetryAt(now: Date, problem: CertProblem, attempts: number, stored: Date | null): Date {
  const kept = stored !== null && stored.getTime() <= now.getTime() + MAX_CERT_RETRY_MS ? stored.getTime() : 0;
  return new Date(Math.max(certRetryAt(now, problem, attempts).getTime(), kept));
}

/** A `requested` host with no certificate and no reported failure after this long counts as failed `other`. */
export const CERT_REQUEST_TIMEOUT_MS = 10 * MIN;
export const MANUAL_CHECK_MIN_INTERVAL_MS = 10_000;
export const MANUAL_CERT_RETRY_GAP_MS = 15 * MIN;

/**
 * A stored time, never later than `now`. A clock that ran ahead and was set right leaves times in the future, and a
 * check that waits for them waits for the clock to catch up (#298).
 */
export function notLaterThan(stored: Date, now: Date): Date {
  return stored.getTime() > now.getTime() ? now : stored;
}

/** A name is looked up when its time came. A last check stamped later than now shows the time set with it is not to be trusted. */
export function dnsCheckDue(row: Pick<DomainRow, "dnsNextCheckAt" | "dnsCheckedAt">, now: Date): boolean {
  return row.dnsNextCheckAt <= now || (row.dnsCheckedAt !== null && row.dnsCheckedAt > now);
}

/** "Check now" is held back by a check under 10 seconds old, never by one stamped later than now. */
export function recentlyChecked(checkedAt: Date | null, now: Date): boolean {
  if (checkedAt === null) return false;
  const age = now.getTime() - checkedAt.getTime();
  return age >= 0 && age < MANUAL_CHECK_MIN_INTERVAL_MS;
}

/**
 * True 15 minutes after the last order, and when no order is known. An order stamped later than now counts as placed
 * now, so the gap holds (at most 4 orders an hour, under the issuer's 5 failures an hour); the reconcilers store now as
 * that time, so the gap ends 15 minutes later and never waits for the clock.
 */
export function orderGapPassed(requestedAt: Date | null, now: Date): boolean {
  return requestedAt === null || now.getTime() - notLaterThan(requestedAt, now).getTime() >= MANUAL_CERT_RETRY_GAP_MS;
}

/**
 * The retry time of a failed row whose order time was read as now: the stored time when it is at or after the end of the
 * 15-minute gap that now starts, otherwise that end, so the page never says "We'll try again" at a time that has passed
 * while the gap holds the order back (#298).
 */
export function retryAfterOrderGap(stored: Date | null, now: Date): Date {
  const gapEnd = new Date(now.getTime() + MANUAL_CERT_RETRY_GAP_MS);
  return stored !== null && stored.getTime() >= gapEnd.getTime() ? stored : gapEnd;
}

/** The earlier retry time "Check now" may set, or null for no change. */
export function manualCertRetryAt(
  now: Date,
  row: Pick<DomainRow, "certStatus" | "certProblem" | "certRequestedAt" | "certRetryAt">,
): Date | null {
  // No request time means the 15-min gap cannot be enforced: fail closed.
  if (row.certStatus !== "failed" || row.certProblem === "rate_limited" || !row.certRequestedAt) return null;
  const earliest = orderGapPassed(row.certRequestedAt, now)
    ? now.getTime()
    : notLaterThan(row.certRequestedAt, now).getTime() + MANUAL_CERT_RETRY_GAP_MS;
  const t = row.certRetryAt ? Math.min(earliest, row.certRetryAt.getTime()) : earliest;
  return new Date(t);
}
