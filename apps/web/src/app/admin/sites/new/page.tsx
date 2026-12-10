import { redirect } from "next/navigation";
import { AppCatalog } from "@/components/app-stacks/app-catalog";
import { SiteTypeCards } from "@/components/customer/site-type-cards";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import {
  fetchServerAdminAppTemplatesCatalog,
  fetchServerAdminSiteTypesCatalog,
  fetchServerMe,
} from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.apps.catalog.title);

export default async function AdminNewAppPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, me, types] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerMe(),
    fetchServerAdminSiteTypesCatalog(),
  ]);
  const stacksOn = me?.platformCapabilities?.applicationStacksAvailable === true;
  const catalog = stacksOn ? await fetchServerAdminAppTemplatesCatalog() : null;
  const wordpress = types?.siteTypes ?? [null];
  const templates = catalog?.ok ? catalog.data.templates : [];
  const catalogFailed = catalog !== null && !catalog.ok && catalog.code !== "NOT_SUPPORTED";
  if (templates.length === 0 && !catalogFailed && wordpress.length <= 1) redirect("/admin/sites/new/wordpress");

  return (
    <div className="space-y-6">
      <PageHeader title={m.apps.catalog.title} subtitle={templates.length > 0 ? m.apps.catalog.isolation : undefined} />
      {catalogFailed && (
        <Alert variant="warning" role="alert">
          <AlertDescription>{m.apps.list.partial}</AlertDescription>
        </Alert>
      )}
      {wordpress.length > 0 && <SiteTypeCards m={m} types={wordpress} limit={null} hrefBase="/admin/sites/new/wordpress" />}
      {catalog?.ok && templates.length > 0 && <AppCatalog entries={templates} categories={catalog.data.categories} hrefBase="/admin/sites/new" />}
    </div>
  );
}
