import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { AppTemplateEditor } from "@/components/admin/app-template-editor";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.appTemplates.create);

/** A new application template, starting from the catalog's skeleton; the only upstream read is the capability. */
export default async function NewAppTemplatePage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  const t = m.admin.appTemplates;
  // A failed read of the account is not "the feature is off": the notice is for an account that was read.
  if (me === null) return <PageLoadError title={t.create} m={m} />;
  if (me.platformCapabilities.applicationTemplatesAvailable !== true) return <FeatureOff title={t.create}>{t.notAvailable}</FeatureOff>;

  return (
    <div className="space-y-6">
      <PageHeader title={t.create} subtitle={t.editor.newSubtitle} />
      <AppTemplateEditor csrfToken={session.csrfToken} target={{ kind: "create" }} initialSource={t.editor.starter} />
    </div>
  );
}
