import { visitPrefix } from "@/lib/impersonation";
import { redirect } from "next/navigation";
import { AppRecoveryForm } from "@/components/app-stacks/app-recovery-form";
import { AppCatalog } from "@/components/app-stacks/app-catalog";
import { appsGate } from "@/components/app-stacks/apps-unavailable";
import { SiteTypeCards } from "@/components/customer/site-type-cards";
import { PageLoadError } from "@/components/shared/page-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { optional, siteLimitOf } from "@/lib/customer-reads";
import { pageTitle } from "@/lib/page-title";
import { fetchServerCustomerSiteTypes, fetchServerDeletedAppStackBackups, fetchServerOrg, fetchServerOrgAppTemplates } from "@/lib/server-api";
import { getCustomerContext } from "@/app/(customer)/sites/data";

export const generateMetadata = () => pageTitle((m) => m.apps.catalog.title);

export default async function NewAppPage() {
  const ctx = await getCustomerContext();
  const m = getMessages(await getRequestLocale());
  if (ctx.loadError || !ctx.orgId) return <PageLoadError title={m.apps.catalog.title} m={m} />;
  // A support visit offers WordPress only: the form skips the customer's own reads.
  if (ctx.support !== null) redirect(visitPrefix(ctx.session.impersonation) + "/sites/new");
  const enabled = appsGate(ctx) === null;
  const [types, org, catalog, recovery] = await Promise.all([
    optional(fetchServerCustomerSiteTypes(ctx.orgId)),
    optional(fetchServerOrg(ctx.orgId)),
    enabled ? fetchServerOrgAppTemplates(ctx.orgId) : null,
    enabled ? fetchServerDeletedAppStackBackups(ctx.orgId) : null,
  ]);
  // Unreadable types (a malformed body too) leave one generic WordPress choice: the form then posts the legacy body.
  const wordpress = types?.siteTypes ?? [null];
  const templates = catalog?.ok ? catalog.data.templates : [];
  const catalogFailed = catalog !== null && !catalog.ok && catalog.code !== "NOT_SUPPORTED";
  const copies = recovery?.ok ? recovery.data : [];
  const recoveryFailed = recovery && !recovery.ok && recovery.outcome === "error" && recovery.status !== 403 && recovery.code !== "NOT_SUPPORTED";
  if (templates.length === 0 && copies.length === 0 && !catalogFailed && !recoveryFailed && wordpress.length <= 1) {
    redirect(visitPrefix(ctx.session.impersonation) + "/sites/new");
  }

  return (
    <div className="space-y-6">
      <PageHeader title={m.apps.catalog.title} subtitle={templates.length > 0 ? m.apps.catalog.isolation : undefined} />
      {catalogFailed && (
        <Alert variant="warning" role="alert">
          <AlertDescription>{m.apps.list.partial}</AlertDescription>
        </Alert>
      )}
      {wordpress.length > 0 && <SiteTypeCards m={m} types={wordpress} limit={siteLimitOf(org)} />}
      {catalog?.ok && templates.length > 0 && <AppCatalog entries={templates} categories={catalog.data.categories} />}
      {recoveryFailed && (
        <Alert variant="warning" role="alert">
          <AlertDescription>{m.apps.recovery.loadError}</AlertDescription>
        </Alert>
      )}
      {copies.length > 0 && <AppRecoveryForm key={ctx.orgId} orgId={ctx.orgId} csrfToken={ctx.session.csrfToken} copies={copies} />}
    </div>
  );
}
