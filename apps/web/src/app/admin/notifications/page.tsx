import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerAdminNotifications } from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { NotificationSettings } from "@/components/shared/notification-settings";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.notifications.title);

/** The server's notifications: every kind of alert of the Health page (ADR-0040 N11). */
export default async function AdminNotificationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, settings] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminNotifications()]);
  const t = m.notifications;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={m.admin.notifications.intro} />
      <div className="max-w-3xl">
        {settings ? (
          <NotificationSettings csrfToken={session.csrfToken} initial={settings} base="/api/admin/notifications" />
        ) : (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{m.errors.generic}</AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}
