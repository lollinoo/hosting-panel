import { redirect } from "next/navigation";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { fetchServerMe, fetchServerOrgNotifications } from "@/lib/server-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { NotificationSettings } from "@/components/shared/notification-settings";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.notifications.title);

/**
 * A customer's notifications: their own sites only (ADR-0040 N11). A server administrator has the server's
 * page, also during a support visit: the visit does not carry the permission to change a customer's channels. The page is
 * its content only, in the shared layout of the customer's pages, and it answers for its own failed read.
 */
export default async function AccountNotificationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  if (session.user.isServerAdmin || session.activeConsole === "admin") redirect("/admin/notifications");

  const me = await fetchServerMe();
  const m = getMessages(await getRequestLocale());
  const t = m.notifications;
  const orgId = me?.memberships[0]?.organizationId ?? null;
  const settings = orgId ? await fetchServerOrgNotifications(orgId) : null;

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title={t.title} subtitle={t.intro} />
      {settings?.ok ? (
        <NotificationSettings csrfToken={session.csrfToken} initial={settings.data} base={`/api/bff/orgs/${orgId}/notifications`} />
      ) : settings && settings.status === 403 ? (
        <Alert role="status">
          <AlertDescription>{t.notAllowed}</AlertDescription>
        </Alert>
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.shell.loadErrorBody}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
