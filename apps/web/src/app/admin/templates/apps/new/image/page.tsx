import { redirect } from "next/navigation";
import { APP_IMAGE_ALLOWLIST } from "@hosting-panel/contracts";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { AppTemplateImageForm } from "@/components/admin/app-template-image-form";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.appTemplates.imageForm.title);

/**
 * A new application template from one image (ADR-0043): the form writes the source, the usual editor validates and
 * saves it. The only upstream read is the capability; the software offered is the panel's own allowlist.
 */
export default async function NewAppTemplateFromImagePage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  const t = m.admin.appTemplates;
  // A failed read of the account is not "the feature is off": the notice is for an account that was read.
  if (me === null) return <PageLoadError title={t.imageForm.title} m={m} />;
  if (me.platformCapabilities.applicationTemplatesAvailable !== true)
    return <FeatureOff title={t.imageForm.title}>{t.notAvailable}</FeatureOff>;

  return (
    <div className="space-y-6">
      <PageHeader title={t.imageForm.title} subtitle={t.imageForm.intro} />
      <AppTemplateImageForm
        csrfToken={session.csrfToken}
        repositories={APP_IMAGE_ALLOWLIST.map((row) => row.repository)}
        categories={Object.keys(t.category)}
      />
    </div>
  );
}
