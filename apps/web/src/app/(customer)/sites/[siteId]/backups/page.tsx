import { CloudConnections } from "@/components/cloud-connections";
import { visitPrefix } from "@/lib/impersonation";
import type { SiteBackupPolicyDto, SiteBackupsDto } from "@hosting-panel/contracts";
import { notFound } from "next/navigation";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { SiteBackups } from "@/components/customer/site-backups";
import { LoadError } from "@/components/shared/load-error";
import { FeatureOff } from "@/components/shared/page-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/ui/states";
import { errorMessage, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerSiteBackupPolicy, serverGet } from "@/lib/server-api";

// The destination chooser is optional: any failure to read the policy simply hides it.
async function loadPolicy(orgId: string, siteId: string): Promise<SiteBackupPolicyDto | null> {
  try {
    return await fetchServerSiteBackupPolicy(orgId, siteId);
  } catch {
    return null;
  }
}

export const generateMetadata = () => pageTitle((m) => m.site.tabs.backups);

// Render the customer site Backups tab by loading site ownership and backup state server-side.
export async function SiteBackupsPage({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ siteId }, resolvedSearch, { orgId, session, loadError }, locale] = await Promise.all([
    params,
    searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>),
    getCustomerContext(),
    getRequestLocale(),
  ]);
  const m = getMessages(locale);

  const rawDownload = Array.isArray(resolvedSearch.download)
    ? resolvedSearch.download[0]
    : resolvedSearch.download;
  const initialDownloadError =
    rawDownload === "gone" ? "gone" : rawDownload === "failed" ? "failed" : null;

  const siteRes = await getSite(orgId, siteId);
  if (!siteRes.ok) {
    if (siteRes.outcome === "notFound") notFound();
    return <LoadError m={m} />;
  }
  if (loadError || !orgId || !session) {
    return <LoadError m={m} />;
  }

  // Started first so the backups read stays the page's main (and last) request.
  const policyPromise = loadPolicy(orgId, siteId);
  const backupsRes = await serverGet<SiteBackupsDto>(
    `v1/organizations/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}/backups`,
    { timeoutMs: 20_000 },
  );

  if (!backupsRes.ok) {
    if (backupsRes.outcome === "notFound") notFound();
    if (backupsRes.status === 422) {
      return <FeatureOff>{m.site.backups.notAvailable}</FeatureOff>;
    }
    if (backupsRes.status === 403) {
      return (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {backupsRes.code === "ORGANIZATION_SUSPENDED" ? m.site.backups.errors.ORGANIZATION_SUSPENDED : errorMessage(m, "PERMISSION_DENIED")}
          </AlertDescription>
        </Alert>
      );
    }
    if (backupsRes.code === "NODE_TUNNEL_OFFLINE") {
      return <ErrorState title={m.shell.loadErrorTitle} body={errorMessage(m, "NODE_TUNNEL_OFFLINE")} />;
    }
    return <LoadError m={m} />;
  }

  const policy = await policyPromise;
  const basePath = `${visitPrefix(session.impersonation)}/api/bff/orgs/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(siteId)}/backups`;
  return (
    <>
    {!session.impersonation && <CloudConnections csrfToken={session.csrfToken} orgId={orgId}
      {...(policy ? { site: { id: siteId, policy, path: basePath.replace(/\/backups$/, "/backup-policy") } } : {})} />}
    <SiteBackups
      basePath={basePath}
      initial={backupsRes.data}
      csrfToken={session.csrfToken}
      siteName={siteRes.data.name}
      initialDownloadError={initialDownloadError}
      policy={policy}
    />
    </>
  );
}

export default SiteBackupsPage;
