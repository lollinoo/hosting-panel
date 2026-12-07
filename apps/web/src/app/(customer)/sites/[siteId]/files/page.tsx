import { Suspense } from "react";
import { getCustomerContext, getSite } from "@/app/(customer)/sites/data";
import { FilesNotReady, FilesPanel } from "@/components/customer/files-panel";
import { LoadError } from "@/components/shared/load-error";
import { PageHeader } from "@/components/ui/page-header";
import { pageTitle } from "@/lib/page-title";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";

export const generateMetadata = () => pageTitle((m) => m.site.tabs.files);

export default async function SiteFilesPage({
  params,
}: {
  params: Promise<{ siteId: string }>;
}) {
  const { siteId } = await params;
  const { session, orgId } = await getCustomerContext();
  const result = await getSite(orgId, siteId);
  if (!result.ok) return result.outcome === "error" ? <LoadError m={getMessages(await getRequestLocale())} /> : null; // a 404 is the layout's page
  if (!session || !orgId) return null;

  const m = getMessages(await getRequestLocale());
  return (
    <div className="space-y-6">
      <PageHeader title={m.site.tabs.files} />
      {result.data.status === "deploying" ? (
        <FilesNotReady />
      ) : (
        <Suspense>
          <FilesPanel
            apiBase={`/api/bff/orgs/${orgId}/managed-sites/${result.data.id}`}
            orgId={orgId}
            siteId={result.data.id}
            csrfToken={session.csrfToken}
          />
        </Suspense>
      )}
    </div>
  );
}
