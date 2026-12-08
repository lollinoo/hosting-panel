import { notFound, redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminSiteTemplate } from "@/lib/server-api";
import { PageLoadError } from "@/components/shared/page-notice";
import { SiteTemplateDetail } from "@/components/admin/site-template-detail";

export const dynamic = "force-dynamic";

/** A record page is named by its section: the template's own name is the page's heading. */
export const generateMetadata = () => pageTitle((m) => m.admin.templates.title);

export default async function AdminTemplatePage({ params }: { params: Promise<{ templateId: string }> }) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { templateId } = await params;
  const [m, res] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminSiteTemplate(templateId)]);
  if (!res.ok) {
    if (res.outcome === "notFound") notFound();
    return <PageLoadError title={m.admin.templates.title} m={m} />;
  }
  return <SiteTemplateDetail template={res.data} csrfToken={session.csrfToken} />;
}
