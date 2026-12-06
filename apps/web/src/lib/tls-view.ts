import {
  certificateExpiryTier,
  traefikNameMatches,
  TLS_INVENTORY_FILTERS,
  TLS_VALIDITY_MARGIN_MS,
  type CertificateExpiryTier,
  type SiteDomainDto,
  type TlsCertificateDto,
  type TlsCertificateVersionDto,
  type TlsInventoryFilter,
} from "@hosting-panel/contracts";
import { errorMessage, format, type Messages } from "@/i18n";

/** How one address gets its certificate: the Let's Encrypt challenge in use, or an imported certificate. */
export function tlsModeOf(d: SiteDomainDto): "http-01" | "dns-01" | "manual" {
  return d.tls.mode === "manual" ? "manual" : d.challenge;
}

/** The certificates the API says cover a domain (`coveredDomains`); names are never matched against SANs here. */
export function certificatesCovering(list: readonly TlsCertificateDto[], domainId: string): TlsCertificateDto[] {
  return list.filter((c) => c.coveredDomains.some((d) => d.domainId === domainId));
}

/** The version an address would use for a certificate: the active one, else the pending one. */
export function usableVersion(c: TlsCertificateDto): TlsCertificateVersionDto | null {
  return c.versions.find((v) => v.id === c.activeVersionId) ?? c.versions.find((v) => v.status === "pending") ?? null;
}

/**
 * The certificates that cover every one of `hostnames` (addresses not on the page yet, so there is no domain id), each
 * with the version the address would use. The match is the proxy's own (`traefikNameMatches`): a wildcard stands for
 * one label. The add accepts any version of the organisation that covers the names, so the page offers the same version
 * it offers for a switch, except one the API would refuse with CERTIFICATE_EXPIRED: a version that has less than 24 hours
 * left (`TLS_VALIDITY_MARGIN_MS`) at `now` (milliseconds), or whose end date is not a date.
 */
export function certificatesCoveringHosts(
  list: readonly TlsCertificateDto[],
  hostnames: readonly string[],
  now: number,
): Array<{ certificate: TlsCertificateDto; version: TlsCertificateVersionDto }> {
  if (hostnames.length === 0) return [];
  const found: Array<{ certificate: TlsCertificateDto; version: TlsCertificateVersionDto }> = [];
  for (const certificate of list) {
    const version = usableVersion(certificate);
    if (!version || !(Date.parse(version.notAfter) - now >= TLS_VALIDITY_MARGIN_MS)) continue;
    if (hostnames.every((host) => version.sanDns.some((name) => traefikNameMatches(host, name)))) {
      found.push({ certificate, version });
    }
  }
  return found;
}

export type ExpiryBadgeVariant = "ok" | "warn" | "down";
export type ExpiryIcon = "ok" | "clock" | "alert";
/** The key of `site.domains.tls.expiry` to show: "valid until {date}", "expires in {n} days", 1 day, today, "expired on {date}". */
export type ExpiryTextKey = keyof Messages["site"]["domains"]["tls"]["expiry"];

const EXPIRY: Record<CertificateExpiryTier, { variant: ExpiryBadgeVariant; icon: ExpiryIcon }> = {
  ok: { variant: "ok", icon: "ok" },
  // A valid certificate with a renewal ahead: still ok. The sentence says how long is left, and `warn` is for the next tier.
  notice: { variant: "ok", icon: "clock" },
  warning: { variant: "warn", icon: "clock" },
  critical: { variant: "down", icon: "alert" },
  expired: { variant: "down", icon: "alert" },
};

/** Tier, days left and the text key + icon + badge variant to show for it (never colour alone). */
export function expiryView(notAfter: string | Date, now: Date) {
  const { tier, daysLeft } = certificateExpiryTier(notAfter, now);
  const textKey: ExpiryTextKey =
    tier === "ok" ? "valid" : tier === "expired" ? "expired" : daysLeft <= 0 ? "today" : daysLeft === 1 ? "oneDay" : "days";
  return { tier, daysLeft, textKey, ...EXPIRY[tier] };
}

/** The expiry sentence for a certificate end date. */
export function expiryText(m: Messages, notAfter: string | Date, now: Date, locale: string): string {
  const v = expiryView(notAfter, now);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(notAfter));
  return format(m.site.domains.tls.expiry[v.textKey], { date, n: v.daysLeft });
}

/**
 * The text for a CERTIFICATE_* API error, or null for any other code (the caller falls back to its own text). The reason
 * of the first detail with a text of its own wins over the code's text, whatever the code (`CERTIFICATE_IN_USE` with
 * `captures_host` says what would happen, not "still used by a domain"); the PEM shape reasons belong to
 * `CERTIFICATE_INVALID` only.
 */
export function tlsErrorText(
  m: Messages,
  code: string,
  details: ReadonlyArray<{ field?: string; reason?: string }> = [],
): string | null {
  if (!code.startsWith("CERTIFICATE_")) return null;
  const t = m.site.domains.tls;
  for (const { reason } of details) {
    if (!reason) continue;
    if (code === "CERTIFICATE_INVALID" && Object.hasOwn(t.pemReason, reason)) return (t.pemReason as Record<string, string>)[reason]!;
    if (Object.hasOwn(t.reason, reason)) return (t.reason as Record<string, string>)[reason]!;
  }
  return errorMessage(m, code);
}

type Param = string | string[] | undefined;
const first = (v: Param): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? ""));
const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

/** The admin inventory query from `searchParams`: unknown filter -> all, q trimmed to 128, first value of an array. */
export function parseInventoryQuery(sp: Record<string, Param>): { filter: TlsInventoryFilter; q: string; site: string | null } {
  const f = first(sp.filter);
  const filter = (TLS_INVENTORY_FILTERS as readonly string[]).includes(f) ? (f as TlsInventoryFilter) : "all";
  const site = first(sp.site).trim();
  return { filter, q: first(sp.q).trim().slice(0, 128), site: ID_SHAPE.test(site) ? site : null };
}
