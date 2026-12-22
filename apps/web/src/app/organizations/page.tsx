import { redirect } from "next/navigation";
import { AuthFrame } from "@/components/auth/auth-frame";
import { OrganizationPicker } from "@/components/auth/organization-picker";
import { availableOrganizations } from "@/lib/organization";
import { pageTitle } from "@/lib/page-title";
import { fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const generateMetadata = () => pageTitle((m) => m.shell.switcher.chooseOrganization);

export default async function OrganizationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  if (session.user.isServerAdmin || session.dedicated || session.impersonation) redirect("/");
  const me = await fetchServerMe();
  const choices = me ? availableOrganizations(me) : null;
  if (choices?.length === 0) redirect("/apps");
  return (
    <AuthFrame>
      <OrganizationPicker choices={choices} activeId={session.activeOrgId} csrfToken={session.csrfToken} />
    </AuthFrame>
  );
}
