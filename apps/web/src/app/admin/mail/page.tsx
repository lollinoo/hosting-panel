import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminMailRelay } from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { MailRelayForm } from "@/components/admin/mail-relay-form";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.mail.title);

export default async function AdminMailPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, settings] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminMailRelay()]);
  const t = m.admin.mail;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {settings ? (
        <MailRelayForm csrfToken={session.csrfToken} initial={settings} adminEmail={session.user.email} />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.errors.generic}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
