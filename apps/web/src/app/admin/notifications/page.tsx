import { redirect } from "next/navigation";
import { NotificationSettings } from "@/components/shared/notification-settings";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminNotifications } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.notifications.title);

export default async function AdminNotificationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, settings] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminNotifications()]);

  return (
    <div className="space-y-6">
      <PageHeader title={m.notifications.title} subtitle={m.admin.notifications.intro} />
      {settings ? (
        <NotificationSettings csrfToken={session.csrfToken} initial={settings} base="/api/admin/notifications" />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.errors.generic}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
