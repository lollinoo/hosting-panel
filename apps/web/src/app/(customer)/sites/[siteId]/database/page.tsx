import { visitPrefix } from "@/lib/impersonation";
import { notFound } from "next/navigation";
import type { SiteDatabasesDto } from "@hosting-panel/contracts";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { SiteDatabases } from "@/components/customer/site-databases";
import { LoadError } from "@/components/shared/load-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/ui/states";
import { FeatureOff } from "@/components/shared/page-notice";
import { errorMessage, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { serverGet } from "@/lib/server-api";

export const generateMetadata = () => pageTitle((m) => m.site.tabs.database);

export async function SiteDatabasePage({ params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const [{ orgId, session, loadError }, locale] = await Promise.all([
    getCustomerContext(),
    getRequestLocale(),
  ]);
  const m = getMessages(locale);

  const siteRes = await getSite(orgId, siteId);
  if (!siteRes.ok) {
    if (siteRes.outcome === "notFound") notFound();
    return <LoadError m={m} />;
  }
  if (loadError || !orgId || !session) {
    return <LoadError m={m} />;
  }

  const dbRes = await serverGet<SiteDatabasesDto>(
    `v1/organizations/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}/databases`,
    { timeoutMs: 20_000 }
  );

  if (!dbRes.ok) {
    if (dbRes.outcome === "notFound") notFound();

    // Databases that are off are a feature that is off; a refusal says why; anything else is an unreadable page.
    if (dbRes.status === 422) return <FeatureOff>{m.site.database.unavailable}</FeatureOff>;
    if (dbRes.status === 403) {
      return (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {dbRes.code === "ORGANIZATION_SUSPENDED" ? m.site.database.errors.ORGANIZATION_SUSPENDED : errorMessage(m, "PERMISSION_DENIED")}
          </AlertDescription>
        </Alert>
      );
    }
    if (dbRes.status === 500 && dbRes.code === "INTERNAL_ERROR") {
      return <ErrorState title={m.shell.loadErrorTitle} body={m.site.database.errors.INTERNAL_ERROR} />;
    }
    if (dbRes.code === "NODE_TUNNEL_OFFLINE") {
      return <ErrorState title={m.shell.loadErrorTitle} body={errorMessage(m, "NODE_TUNNEL_OFFLINE")} />;
    }
    return <LoadError m={m} />;
  }

  const basePath = `${visitPrefix(session.impersonation)}/api/bff/orgs/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}`;
  return (
    <SiteDatabases
      orgId={orgId}
      siteId={siteId}
      basePath={basePath}
      initial={dbRes.data}
      csrfToken={session.csrfToken}
    />
  );
}

export default SiteDatabasePage;
