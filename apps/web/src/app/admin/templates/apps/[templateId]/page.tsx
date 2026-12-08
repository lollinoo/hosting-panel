import { notFound, redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminAppTemplate, fetchServerAdminAppTemplateUsage } from "@/lib/server-api";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";
import { AppTemplateDetail } from "@/components/admin/app-template-detail";

export const dynamic = "force-dynamic";

// A record page: the tab says the section, so no extra read is made for the template's name.
export const generateMetadata = () => pageTitle((m) => m.admin.appTemplates.title);

/** One application template: its header, details, versions and installations (see `AppTemplateDetail`). */
export default async function AdminAppTemplatePage({ params }: { params: Promise<{ templateId: string }> }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { templateId } = await params;
  const [m, r, usage] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAdminAppTemplate(templateId),
    fetchServerAdminAppTemplateUsage(templateId),
  ]);
  const t = m.admin.appTemplates;
  if (!r.ok) {
    if (r.outcome === "notFound") notFound();
    if (r.code === "NOT_SUPPORTED") return <FeatureOff title={t.title}>{t.notAvailable}</FeatureOff>;
    return <PageLoadError title={t.title} m={m} />;
  }

  return <AppTemplateDetail template={r.data} usage={usage.ok ? usage.data : null} csrfToken={session.csrfToken} />;
}
