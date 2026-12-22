import { redirect } from "next/navigation";
import { NotificationSettings } from "@/components/shared/notification-settings";
import { FeatureOff } from "@/components/shared/page-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { activeMembership, availableOrganizations } from "@/lib/organization";
import { pageTitle } from "@/lib/page-title";
import { fetchServerMe, fetchServerOrgNotifications } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.notifications.title);

export default async function AccountNotificationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.isServerAdmin || session.activeConsole === "admin") redirect("/admin/notifications");
  if (session.user.mustChangePassword) redirect("/account/change-password");

  const [m, me] = await Promise.all([getRequestLocale().then(getMessages), fetchServerMe()]);
  const orgId = me && activeMembership(availableOrganizations(me), session.activeOrgId)?.organizationId;
  const result = orgId ? await fetchServerOrgNotifications(orgId) : null;

  return (
    <div className="space-y-6">
      <PageHeader title={m.notifications.title} subtitle={m.notifications.intro} />
      {!orgId || !result || (!result.ok && result.status !== 403) ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.shell.loadErrorBody}</AlertDescription>
        </Alert>
      ) : !result.ok ? (
        <FeatureOff>{m.notifications.notAllowed}</FeatureOff>
      ) : (
        <NotificationSettings
          csrfToken={session.csrfToken}
          initial={result.data}
          base={`/api/bff/orgs/${encodeURIComponent(orgId)}/notifications`}
        />
      )}
    </div>
  );
}
