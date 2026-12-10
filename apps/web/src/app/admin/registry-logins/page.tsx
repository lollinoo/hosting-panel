import { redirect } from "next/navigation";
import { RegistryLogins } from "@/components/admin/registry-logins";
import { RegistryLoginsCatalog } from "@/components/admin/registry-logins-catalog";
import { FeatureOff, PageLoadError } from "@/components/shared/page-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminRegistryLogins, fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.registryLogins.title);

/** The registry logins the server presents when an application image comes from a registry that asks for one; the server refuses them where application templates are off. */
export default async function AdminRegistryLoginsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  const t = m.admin.registryLogins;
  // A failed read of the account is not "the feature is off": the notice is for an account that was read.
  if (me === null) return <PageLoadError title={t.title} m={m} />;
  if (me.platformCapabilities?.applicationTemplatesAvailable !== true) {
    return <FeatureOff title={t.title}>{m.admin.appTemplates.notAvailable}</FeatureOff>;
  }
  const logins = await fetchServerAdminRegistryLogins();

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {logins ? (
        <RegistryLoginsCatalog initial={logins}>
          <RegistryLogins csrfToken={session.csrfToken} initial={logins} />
        </RegistryLoginsCatalog>
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{t.loadFailed}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
