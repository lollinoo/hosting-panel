import { visitPrefix } from "@/lib/impersonation";
import { SiteLogs } from "@/components/customer/site-logs";
import { LoadError } from "@/components/shared/load-error";
import { pageTitle } from "@/lib/page-title";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getCustomerContext, getSite } from "../../data";

export const generateMetadata = () => pageTitle((m) => m.site.tabs.logs);

export default async function SiteLogsPage({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { orgId, session } = await getCustomerContext();
  const result = await getSite(orgId, siteId);
  if (!result.ok) return result.outcome === "error" ? <LoadError m={getMessages(await getRequestLocale())} /> : null; // a 404 is the layout's page
  if (!orgId) return null;
  const m = getMessages(await getRequestLocale());
  return (
    <div className="space-y-6">
      <SiteLogs heading={m.site.tabs.logs} headingLevel={2} url={`${visitPrefix(session.impersonation)}/api/bff/orgs/${orgId}/managed-sites/${result.data.id}/logs?tail=200`} />
    </div>
  );
}
