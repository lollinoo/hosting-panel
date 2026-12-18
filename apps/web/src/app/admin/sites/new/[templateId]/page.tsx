import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AppWizard } from "@/components/app-stacks/app-wizard";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/states";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import {
  fetchServerAdminAppTemplateCatalogEntry,
  fetchServerAdminSites,
  fetchServerHosts,
  fetchServerMe,
  fetchServerNodePools,
} from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.apps.catalog.title);

export default async function AdminAppWizardPage({ params }: { params: Promise<{ templateId: string }> }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { templateId } = await params;
  const [m, me, list, hosts, nodePools] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerMe(),
    fetchServerAdminSites(),
    fetchServerHosts(),
    fetchServerNodePools(),
  ]);
  if (!me || !list) return <PageLoadError title={m.apps.catalog.title} m={m} />;
  if (me.platformCapabilities?.applicationStacksAvailable !== true) {
    return <FeatureOff title={m.apps.catalog.title}>{m.apps.unavailable.off}</FeatureOff>;
  }
  const r = await fetchServerAdminAppTemplateCatalogEntry(templateId);
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    return r.code === "NOT_SUPPORTED" ? (
      <FeatureOff title={m.apps.catalog.title}>{m.apps.unavailable.off}</FeatureOff>
    ) : (
      <PageLoadError title={m.apps.catalog.title} m={m} />
    );
  }
  if (list.customers.length === 0) {
    return (
      <div className="space-y-6">
        <PageHeader title={r.data.name} />
        <EmptyState
          title={m.admin.sites.noCustomerTitle}
          body={m.admin.sites.noCustomerBody}
          action={
            <Button asChild>
              <Link href="/admin/users">{m.admin.sites.openUsers}</Link>
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <AppWizard
      csrfToken={session.csrfToken}
      entry={r.data}
      apiBase="/api/admin/app-stacks"
      backHref="/admin/sites/new"
      appsHref="/admin/sites"
      detailBase="/admin/apps"
      customers={list.customers}
      hosts={hosts ?? []}
      nodePools={nodePools}
    />
  );
}
