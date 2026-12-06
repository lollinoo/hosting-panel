import { DOMAIN_HELD_REASON, type SiteDomainDto } from "@hosting-panel/contracts";
import type { Messages } from "@/i18n";
import type { Tone as PillTone } from "@/components/ui/status-pill";

type Tone = "ok" | "warn" | "error" | "muted";

/**
 * The tone of the pill for each tone `domainView` names. `muted` is a name being set up or secured, which is the panel
 * working on it. The domains panel and the certificate pill both read this one map; it lives here, not in the panel,
 * because the panel is a client file and the pill is drawn on the server.
 */
export const DOMAIN_TONE = { ok: "ok", warn: "warn", error: "down", muted: "busy" } as const satisfies Readonly<Record<Tone, PillTone>>;
export type DomainLabel = keyof Messages["site"]["domains"]["state"];
export type DomainHint = keyof Messages["site"]["domains"]["hint"];

/** What the customer sees for one address; the first matching rule wins. */
export function domainView(
  d: SiteDomainDto,
  _primary: SiteDomainDto,
  now: Date,
): { tone: Tone; label: DomainLabel; hint: DomainHint | null } {
  if (!d.routed) return { tone: "muted", label: "settingUp", hint: null };
  const c = d.certificate;
  const manual = d.tls.mode === "manual";
  if (d.tls.state === "applying") return { tone: "muted", label: "applyingCertificate", hint: null };
  if (manual && d.tls.state === "failed") return { tone: "error", label: "httpsProblem", hint: "manualApplyFailed" };
  const dnsGateOpen = !manual && d.challenge === "dns-01" && (c.status === "requested" || c.status === "failed");
  if (d.dns.status !== "ok" && !dnsGateOpen) {
    return { tone: "warn", label: "waitingForDns", hint: d.dns.status === "unchecked" ? null : d.dns.status };
  }
  if (c.status === "requested") return { tone: "muted", label: "securing", hint: null };
  if (c.status === "failed") return { tone: "error", label: "httpsProblem", hint: c.problem ?? "other" };
  if (c.status === "active") {
    if (c.expiresAt !== null && new Date(c.expiresAt) <= now) return { tone: "error", label: "httpsExpired", hint: null };
    if (!c.trusted) return { tone: "warn", label: "testCertificate", hint: null };
    return { tone: "ok", label: "secure", hint: null };
  }
  return { tone: "muted", label: "securing", hint: null };
}

/**
 * What the site's header shows of the domains list: the main address, its certificate label (and so the scheme of the
 * link), and the first other address still waiting for DNS. The site layout draws it on the server from this one
 * function, and the Domains tab compares it between two lists to know when the header has to be read again.
 */
export function siteHeaderView(domains: readonly SiteDomainDto[], now: Date) {
  const main = domains.find((d) => d.isPrimary) ?? domains[0];
  const mainLabel = main ? domainView(main, main, now).label : null;
  const dnsWaiting = main ? domains.find((d) => !d.isPrimary && domainView(d, main, now).label === "waitingForDns") : undefined;
  return { main, mainLabel, secure: mainLabel === "secure", dnsWaiting };
}

/** Two lists with the same key give the same header. */
export function siteHeaderKey(domains: readonly SiteDomainDto[], now: Date): string {
  const { main, mainLabel, dnsWaiting } = siteHeaderView(domains, now);
  return JSON.stringify([main?.id ?? null, main?.hostname ?? null, mainLabel, dnsWaiting?.hostname ?? null]);
}

type DomainErrors = Messages["site"]["domains"]["errors"];

/** The customer text for a domain API error, or null to fall back to the generic one. */
export function domainErrorText(
  t: { conflict: string; conflictHeld: string; errors: DomainErrors },
  code: string,
  details: ReadonlyArray<{ field?: string; reason?: string }> = [],
): string | null {
  // A name a published route file still serves: it is free again once that file is refreshed, whoever asks.
  if (code === "DOMAIN_CONFLICT") return details.some((d) => d.reason === DOMAIN_HELD_REASON) ? t.conflictHeld : t.conflict;
  if (code !== "VALIDATION_ERROR") return null;
  if (details.some((d) => d.field === "hostname")) return t.errors.invalidHostname;
  const reason = details.find((d) => d.reason && Object.hasOwn(t.errors, d.reason))?.reason;
  return reason ? t.errors[reason as keyof DomainErrors] : t.errors.invalidHostname;
}
