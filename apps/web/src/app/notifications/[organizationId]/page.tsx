import { notFound, redirect } from "next/navigation";
import { AuthFrame } from "@/components/auth/auth-frame";
import { LoginForm } from "@/components/auth/login-form";
import { OrganizationPicker } from "@/components/auth/organization-picker";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { isValidPathSegment } from "@/lib/bff-guard";
import { activeMembership, availableOrganizations } from "@/lib/organization";
import { fetchServerMe, readAccount } from "@/lib/server-api";

export async function generateMetadata() {
  const title = getMessages(await getRequestLocale()).notifications.title;
  return { title: { absolute: title }, description: null, icons: null };
}

/** A notification can request a company, but only the picker can change the session. */
export default async function NotificationPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await params;
  if (!isValidPathSegment(organizationId)) notFound();
  const account = await readAccount();
  if (!account || account.response.status === 401) return <AuthFrame><LoginForm resume /></AuthFrame>;
  const { session } = account;
  if (session.user.mustChangePassword) redirect("/account/change-password");
  if (session.user.isServerAdmin || session.impersonation || session.dedicated) notFound();
  const me = await fetchServerMe();
  const target = me && activeMembership(availableOrganizations(me), organizationId);
  if (me && !target) notFound();
  if (target && session.activeOrgId === organizationId) redirect("/apps");
  return (
    <main className="flex min-h-screen items-center justify-center bg-surface-2/30 px-6 py-12">
      <OrganizationPicker choices={target ? [target] : null} csrfToken={session.csrfToken} />
    </main>
  );
}
