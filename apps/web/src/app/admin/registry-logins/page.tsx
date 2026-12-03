import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminRegistryLogins } from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { RegistryLogins } from "@/components/admin/registry-logins";

export const dynamic = "force-dynamic";

/** The registry logins the server presents when an application image comes from a registry that asks for one. */
export default async function AdminRegistryLoginsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, logins] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminRegistryLogins()]);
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
