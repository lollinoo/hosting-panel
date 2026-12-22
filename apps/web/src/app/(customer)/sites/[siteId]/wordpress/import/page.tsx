import { visitPrefix } from "@/lib/impersonation";
import { isWordpressSite } from "@hosting-panel/contracts";
import { notFound } from "next/navigation";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { WordpressImport } from "@/components/customer/wordpress-import";
import { LoadError } from "@/components/shared/load-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/ui/states";
import { FeatureOff } from "@/components/shared/page-notice";
import { errorMessage, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { serverGet } from "@/lib/server-api";

export const generateMetadata = () => pageTitle((m) => m.site.wordpress.import.title);

// Render the WordPress import wizard, rebuilt on every load from the stored import state.
export default async function SiteWordpressImportPage({ params }: { params: Promise<{ siteId: string }> }) {
  const [{ siteId }, { orgId, session, loadError, capabilities }, locale] = await Promise.all([
    params,
    getCustomerContext(),
    getRequestLocale(),
  ]);
  const m = getMessages(locale);
  const t = m.site.wordpress;

  const siteRes = await getSite(orgId, siteId);
  if (!siteRes.ok) {
    if (siteRes.outcome === "notFound") notFound();
    return <LoadError m={m} />;
  }
  if (!isWordpressSite(siteRes.data)) notFound();
  if (loadError || !orgId || !session) return <LoadError m={m} />;

  const refusal = (message: string) => (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
  if (capabilities?.wordpressToolsAvailable !== true) return <FeatureOff>{t.notAvailable}</FeatureOff>;

  const sitePath = `${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}`;
  const res = await serverGet<unknown>(`v1/organizations/${sitePath}/wordpress/import`, { timeoutMs: 20_000 });

  if (!res.ok) {
    if (res.outcome === "notFound") notFound();
    if (res.status === 403) return refusal(res.code === "ORGANIZATION_SUSPENDED" ? t.errors.suspended : errorMessage(m, "PERMISSION_DENIED"));
    if (res.code === "NODE_TUNNEL_OFFLINE") {
      return <ErrorState title={m.shell.loadErrorTitle} body={errorMessage(m, "NODE_TUNNEL_OFFLINE")} />;
    }
    return <LoadError m={m} />;
  }

  return (
    <WordpressImport
      basePath={`${visitPrefix(session.impersonation)}/api/bff/orgs/${sitePath}/wordpress/import`}
      initial={res.data}
      siteName={siteRes.data.name}
      csrfToken={session.csrfToken}
      backupsHref={`/sites/${encodeURIComponent(siteId)}/backups`}
    />
  );
}
