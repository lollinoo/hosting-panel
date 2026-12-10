import { redirect } from "next/navigation";
import { CertificateInventory } from "@/components/admin/certificate-inventory";
import { CertificatesCatalog } from "@/components/admin/certificates-catalog";
import { DnsProviderForm } from "@/components/admin/dns-provider-form";
import { TlsAlerts } from "@/components/admin/tls-alerts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages, type Messages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import {
  fetchServerAdminDnsProvider,
  fetchServerAdminSiteDomainsResult,
  fetchServerAdminSiteTlsCertificates,
  fetchServerAdminSites,
  fetchServerAdminTlsAlerts,
  fetchServerAdminTlsCertificates,
  fetchServerMe,
} from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";
import { parseInventoryQuery } from "@/lib/tls-view";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.certificates.title);

type SearchParams = Record<string, string | string[] | undefined>;

/** Alerts, filters and the table; loads its own data so the DNS form does not wait for it. */
async function InventorySection({ searchParams, csrfToken, m }: { searchParams: SearchParams; csrfToken: string; m: Messages }) {
  const { filter, q, site } = parseInventoryQuery(searchParams);
  const [items, alerts, sitesList, me] = await Promise.all([
    fetchServerAdminTlsCertificates({ filter, q }),
    fetchServerAdminTlsAlerts(),
    fetchServerAdminSites(),
    fetchServerMe(),
  ]);
  const sites = (sitesList?.sites ?? []).map((s) => ({ id: s.id, name: s.name, owner: s.owner?.name ?? null }));
  // Only a site the API listed is used: the id from the URL never reaches an upstream path unchecked.
  const siteId = site !== null && sites.some((s) => s.id === site) ? site : null;
  const [siteDomains, siteCertificates] = siteId
    ? await Promise.all([fetchServerAdminSiteDomainsResult(siteId), fetchServerAdminSiteTlsCertificates(siteId)])
    : [null, null];
  // A failed read of the chosen site's domains or certificates is not an empty list: the import would compare the
  // certificate with no address. The load alert takes the import's place until both are read.
  // A failed read of the site list is the same: the picker is empty and a URL's site cannot be checked.
  const siteReadFailed = sitesList === null || (siteId !== null && !(siteDomains?.ok === true && siteCertificates !== null));
  return (
    <>
      <TlsAlerts alerts={alerts} />
      {items ? (
        <CertificateInventory
          items={items}
          sites={sites}
          siteId={siteId}
          domains={siteDomains?.ok ? siteDomains.data.domains : []}
          certificates={siteCertificates ?? []}
          siteReadFailed={siteReadFailed}
          query={{ filter, q }}
          manualAvailable={me === null ? null : me.platformCapabilities.manualTlsCertificatesAvailable === true}
          csrfToken={csrfToken}
          now={new Date().toISOString()}
        />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.admin.certificates.inventory.unavailable}</AlertDescription>
        </Alert>
      )}
    </>
  );
}

export default async function AdminCertificatesPage({ searchParams }: { searchParams?: Promise<SearchParams> } = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, settings, sp] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminDnsProvider(), searchParams ?? {}]);
  const t = m.admin.certificates;

  const inventorySection = <InventorySection searchParams={sp} csrfToken={session.csrfToken} m={m} />;
  const dnsProviderPanel = settings ? (
    <DnsProviderForm csrfToken={session.csrfToken} initial={settings} />
  ) : (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{m.errors.generic}</AlertDescription>
    </Alert>
  );

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <CertificatesCatalog dnsSettings={settings}>{dnsProviderPanel}</CertificatesCatalog>
      {inventorySection}
    </div>
  );
}
