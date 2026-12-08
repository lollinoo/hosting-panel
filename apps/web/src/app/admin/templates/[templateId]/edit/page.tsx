import { notFound, redirect } from "next/navigation";
import { getMessages, format } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminSiteTemplate, fetchServerAdminSiteTemplateVersion } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { SiteTemplateEditor } from "@/components/admin/site-template-editor";

export const dynamic = "force-dynamic";

// A record page: the tab names the section, as the record's own name is in the header.
export const generateMetadata = () => pageTitle((m) => m.admin.templates.title);

/** A new version of a template, starting from one of its versions (`?version=`, the default one without it). */
export default async function EditSiteTemplatePage({
  params,
  searchParams,
}: {
  params: Promise<{ templateId: string }>;
  searchParams?: Promise<{ version?: string | string[] }>;
}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { templateId } = await params;
  const version = (await searchParams)?.version;
  const m = await getRequestLocale().then(getMessages);
  const t = m.admin.templates;

  const detail = await fetchServerAdminSiteTemplate(templateId);
  if (!detail.ok && detail.outcome === "notFound") notFound();
  const base = detail.ok
    ? await fetchServerAdminSiteTemplateVersion(
        templateId,
        typeof version === "string" && version !== "" ? version : detail.data.defaultVersionId,
      )
    : null;
  if (!detail.ok || !base) return <PageLoadError title={t.title} m={m} />;
  const template = detail.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title={format(t.editor.versionTitle, { name: template.name })}
        subtitle={format(t.editor.baseVersion, { version: base.versionNumber })}
      />
      <SiteTemplateEditor
        key={base.id}
        csrfToken={session.csrfToken}
        module={template.module}
        initialSource={base.source}
        target={{ kind: "version", templateId: template.id, archived: template.archivedAt !== null }}
      />
    </div>
  );
}
