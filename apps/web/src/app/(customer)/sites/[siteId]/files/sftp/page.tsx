import { visitPrefix } from "@/lib/impersonation";
import type { SiteSftpDto } from "@hosting-panel/contracts";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { SftpAccess } from "@/components/customer/sftp-access";
import { LoadError } from "@/components/shared/load-error";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/ui/states";
import { pageTitle } from "@/lib/page-title";
import { errorMessage, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { serverGet } from "@/lib/server-api";

export const generateMetadata = () => pageTitle((m) => m.site.files.sftp.title);

export default async function SiteSftpPage({
  params,
}: {
  params: Promise<{ siteId: string }>;
}) {
  const { siteId } = await params;
  const { orgId, session } = await getCustomerContext();
  const result = await getSite(orgId, siteId);
  const m = getMessages(await getRequestLocale());
  if (!result.ok) return result.outcome === "error" ? <LoadError m={m} /> : null; // a 404 is the layout's page
  if (!session || !orgId) return null;
  const sftpRes = await serverGet<SiteSftpDto>(
    `v1/organizations/${encodeURIComponent(orgId)}/managed-sites/${encodeURIComponent(result.data.id)}/sftp`,
    { timeoutMs: 20_000 },
  );
  if (!sftpRes.ok && sftpRes.status !== 403) {
    if (sftpRes.code === "NODE_TUNNEL_OFFLINE") {
      return <ErrorState title={m.shell.loadErrorTitle} body={errorMessage(m, "NODE_TUNNEL_OFFLINE")} />;
    }
    return <LoadError m={m} />;
  }

  const t = m.site.files.sftp;
  return (
    <div className="space-y-6">
      {sftpRes.ok ? (
        <SftpAccess
          basePath={`${visitPrefix(session.impersonation)}/api/bff/orgs/${orgId}/managed-sites/${result.data.id}/sftp`}
          csrfToken={session.csrfToken}
          initial={sftpRes.data}
        />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            {sftpRes.code === "ORGANIZATION_SUSPENDED" ? t.errors.ORGANIZATION_SUSPENDED : m.errors.PERMISSION_DENIED}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
