import { SiteLogs } from "@/components/customer/site-logs";
import { LoadError } from "@/components/shared/load-error";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getCustomerContext, getSite } from "../../data";

export default async function SiteLogsPage({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { orgId } = await getCustomerContext();
  const result = await getSite(orgId, siteId);
  if (!result.ok) return result.outcome === "error" ? <LoadError m={getMessages(await getRequestLocale())} /> : null; // a 404 is the layout's page
  if (!orgId) return null;
  return <SiteLogs url={`/api/bff/orgs/${orgId}/managed-sites/${result.data.id}/logs?tail=200`} />;
}
