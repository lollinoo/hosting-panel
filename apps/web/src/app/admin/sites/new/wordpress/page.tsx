import { redirect } from "next/navigation";
import { AdminNewSite } from "@/components/admin/admin-new-site";
import { PageLoadError } from "@/components/shared/page-notice";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminSites, fetchServerAdminSiteTypesCatalog, fetchServerHosts, fetchServerNodePools } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.sites.createTitle);

export default async function AdminNewWordPressPage({ searchParams }: { searchParams?: Promise<{ type?: string | string[] }> } = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, list, types, hosts, nodePools, query] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAdminSites(),
    fetchServerAdminSiteTypesCatalog(),
    fetchServerHosts(),
    fetchServerNodePools(),
    searchParams,
  ]);
  if (!list) return <PageLoadError title={m.admin.sites.createTitle} m={m} />;
  const type = query?.type;
  return (
    <AdminNewSite
      customers={list.customers}
      csrfToken={session.csrfToken}
      siteTypes={types?.siteTypes ?? []}
      noSiteTypes={types?.siteTypes?.length === 0}
      initialTypeId={typeof type === "string" ? type : null}
      hosts={hosts ?? []}
      nodePools={nodePools}
    />
  );
}
