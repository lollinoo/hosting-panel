import type { SiteDomainDto } from "@hosting-panel/contracts";
import { format, type Locale, type Messages } from "@/i18n";
import { Badge } from "@/components/ui/badge";
import { LocalTime } from "@/components/shared/local-time";
import { domainView } from "@/lib/domain-view";

const VARIANT = { ok: "success", warn: "warning", error: "destructive", muted: "secondary" } as const;

/** HTTPS state of one address; a working certificate shows its end date, and an imported one says so. */
export function CertificatePill({
  domain,
  primary,
  m,
  locale,
  now,
}: {
  domain: SiteDomainDto;
  primary: SiteDomainDto;
  m: Messages;
  locale: Locale;
  now: Date;
}) {
  const view = domainView(domain, primary, now);
  const exp = domain.certificate.expiresAt;
  const pill = domain.tls.mode === "manual" ? m.site.domains.pill.manual : m.site.domains.pill.validUntil;
  // The end is a time: <LocalTime> shows it in UTC, marked as such, until the browser knows the reader's zone. The server's
  // own zone would put a certificate that ends at 02:00 UTC on 2 March a day late for a reader in New York.
  const shown =
    view.label === "secure" && exp ? (
      <LocalTime iso={exp} locale={locale} sentence={format(pill, { date: "{time}" })} />
    ) : (
      m.site.domains.state[view.label]
    );
  return <Badge variant={VARIANT[view.tone]}>{shown}</Badge>;
}
