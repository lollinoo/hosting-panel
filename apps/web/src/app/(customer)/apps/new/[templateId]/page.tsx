import { notFound } from "next/navigation";
import { AppWizard } from "@/components/app-stacks/app-wizard";
import { AppsUnavailable, appsGate } from "@/components/app-stacks/apps-unavailable";
import { PageLoadError } from "@/components/shared/page-notice";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerOrgAppTemplate } from "@/lib/server-api";
import { getCustomerContext } from "@/app/(customer)/sites/data";

export const generateMetadata = () => pageTitle((m) => m.apps.catalog.title);

export default async function AppWizardPage({ params }: { params: Promise<{ templateId: string }> }) {
  const ctx = await getCustomerContext();
  const m = getMessages(await getRequestLocale());
  if (ctx.loadError) return <PageLoadError title={m.apps.catalog.title} m={m} />;
  const gate = appsGate(ctx);
  if (gate) return <AppsUnavailable m={m} reason={gate} title={m.apps.catalog.title} />;
  if (!ctx.orgId) return <PageLoadError title={m.apps.catalog.title} m={m} />;
  const { templateId } = await params;
  const r = await fetchServerOrgAppTemplate(ctx.orgId, templateId);
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    return r.code === "NOT_SUPPORTED" ? <AppsUnavailable m={m} reason="off" title={m.apps.catalog.title} /> : <PageLoadError title={m.apps.catalog.title} m={m} />;
  }
  return <AppWizard orgId={ctx.orgId} csrfToken={ctx.session.csrfToken} entry={r.data} />;
}
