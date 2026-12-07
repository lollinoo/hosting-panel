import { notFound, redirect } from "next/navigation";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminAppTemplate, fetchServerAdminAppTemplateVersion, fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { AppIssueList, AppTemplateEditor } from "@/components/admin/app-template-editor";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";

export const dynamic = "force-dynamic";

// A record page: the tab says the section, so no extra read is made for the template's name.
export const generateMetadata = () => pageTitle((m) => m.admin.appTemplates.title);

/** A new version of an application template, starting from one of its versions (`?version=`, the default one without it). */
export default async function EditAppTemplatePage({
  params,
  searchParams,
}: {
  params: Promise<{ templateId: string }>;
  searchParams?: Promise<{ version?: string | string[] }>;
}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { templateId } = await params;
  const query = (await searchParams)?.version;
  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  const t = m.admin.appTemplates;
  const off = <FeatureOff title={t.title}>{t.notAvailable}</FeatureOff>;
  // A failed read of the account is not "the feature is off": the notice is for an account that was read.
  if (me === null) return <PageLoadError title={t.title} m={m} />;
  if (me.platformCapabilities.applicationTemplatesAvailable !== true) return off;

  const detail = await fetchServerAdminAppTemplate(templateId);
  if (!detail.ok && detail.outcome === "notFound") notFound();
  if (!detail.ok && detail.code === "NOT_SUPPORTED") return off;
  const baseId = detail.ok
    ? typeof query === "string" && query !== ""
      ? query
      : (detail.data.defaultVersionId ?? detail.data.versions[0]?.id)
    : undefined;
  const base = detail.ok && baseId ? await fetchServerAdminAppTemplateVersion(templateId, baseId) : null;
  if (!detail.ok || !base?.ok) return <PageLoadError title={t.title} m={m} />;
  const template = detail.data;
  const version = base.data;

  return (
    <div className="space-y-6">
      {/* The same form as the site template's edit page: saving makes a new version, so the title says so. */}
      <PageHeader
        title={format(m.admin.templates.editor.versionTitle, { name: template.name })}
        subtitle={format(m.admin.templates.editor.baseVersion, { version: version.versionNumber })}
      />
      {!version.valid && (
        <Alert variant="warn" role="status">
          <AlertDescription>
            <p>{t.editor.storedInvalid}</p>
            <AppIssueList issues={version.issues} />
          </AlertDescription>
        </Alert>
      )}
      <AppTemplateEditor
        key={version.id}
        csrfToken={session.csrfToken}
        target={{ kind: "version", templateId: template.id, archived: template.archivedAt !== null }}
        initialSource={version.source}
      />
    </div>
  );
}
