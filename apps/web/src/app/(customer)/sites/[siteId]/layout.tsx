import { notFound } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { StatusPill } from "@/components/customer/status-pill";
import { CertificatePill } from "@/components/customer/certificate-pill";
import { fetchServerSiteDomains } from "@/lib/server-api";
import { siteHeaderView } from "@/lib/domain-view";
import { PageLoadError } from "@/components/shared/page-notice";
import { findWebSiteType } from "@/site-types";
import { getCustomerContext, getSite } from "../data";

export default async function SiteLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ siteId: string }>;
}) {
  const { siteId } = await params;
  const { orgId, loadError, support } = await getCustomerContext();
  if (loadError) return null; // the sites layout already shows the load error
  const result = await getSite(orgId, siteId);
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  if (!result.ok) {
    // Only a real 404 is "page not found"; any other failure says "try again".
    if (result.outcome === "notFound") notFound();
    return <PageLoadError title={support ? m.apps.nav : m.apps.list.title} m={m} />;
  }
  const site = result.data;
  const primary = site.domains.find((d) => d.isPrimary) ?? site.domains[0];
  const domains = await fetchServerSiteDomains(orgId!, siteId); // null: the pills are left out, the page still works
  // The Domains tab refreshes this header when its own copy of the list changes what these three say (issue #328).
  const now = new Date();
  const { main: mainDomain, secure, dnsWaiting } = siteHeaderView(domains?.domains ?? [], now);
  const type = findWebSiteType(site.siteType);
  const origin = primary ? `${secure ? "https" : "http"}://${primary.hostname}` : null;
  const action = type && site.status === "ready" && origin ? type.headerAction(origin) : null;
  const External = ACTION_ICON.external;
  const newTab = <span className="sr-only"> {m.site.opensNewTab}</span>;

  // The one header of every page under the site: its name, its state, and the two links to the site itself. A page's own
  // sections are panels, whose titles are the h2s.
  return (
    <div className="space-y-6">
      <PageHeader
        title={site.name}
        status={
          <>
            <StatusPill status={site.status} driftSummary={site.driftSummary} labels={m.site.status} />
            {mainDomain && <CertificatePill domain={mainDomain} primary={mainDomain} m={m} locale={locale} now={now} />}
            {mainDomain && dnsWaiting && <CertificatePill domain={dnsWaiting} primary={mainDomain} m={m} locale={locale} now={now} />}
          </>
        }
        actions={
          <>
            {action && (
              <Button asChild>
                <a href={action.href} target="_blank" rel="noopener noreferrer">
                  <External aria-hidden />
                  {m.site[action.label]}
                  {newTab}
                </a>
              </Button>
            )}
            {origin && (
              <Button asChild variant="outline">
                <a href={origin} target="_blank" rel="noopener noreferrer">
                  <External aria-hidden />
                  {m.site.visit}
                  {newTab}
                </a>
              </Button>
            )}
          </>
        }
      />
      {children}
    </div>
  );
}
