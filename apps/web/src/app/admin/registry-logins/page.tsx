import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminRegistryLogins, fetchServerMe } from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { RegistryLogins } from "@/components/admin/registry-logins";
import { LoadError } from "@/components/shared/load-error";

export const dynamic = "force-dynamic";

/** The registry logins the server presents when an application image comes from a registry that asks for one; the server refuses them where application templates are off. */
export default async function AdminRegistryLoginsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  // A failed read of the account is not "the feature is off": the notice is for an account that was read.
  if (me === null) return <LoadError m={m} />;
  if (me.platformCapabilities?.applicationTemplatesAvailable !== true)
    return (
      <Alert variant="warning" role="status">
        <AlertDescription>{m.admin.appTemplates.notAvailable}</AlertDescription>
      </Alert>
    );
  const logins = await fetchServerAdminRegistryLogins();
  const t = m.admin.registryLogins;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t.title}</h1>
        <p className="text-sm text-muted-foreground mt-1">{t.subtitle}</p>
      </div>
      {logins ? (
        <RegistryLogins csrfToken={session.csrfToken} initial={logins} />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{t.loadFailed}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
