import { redirect } from "next/navigation";
import { AuthFrame } from "@/components/auth/auth-frame";
import { OrganizationPicker } from "@/components/auth/organization-picker";
import { availableOrganizations } from "@/lib/organization";
import { BrandingProvider } from "@/branding/provider";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { brandingMetadata, getBranding } from "@/lib/branding";
import { getRequestTheme } from "@/theme/server";
import { fetchServerMe } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export async function generateMetadata() {
  const [branding, locale] = await Promise.all([getBranding("host"), getRequestLocale()]);
  const title = getMessages(locale).shell.switcher.chooseOrganization;
  return { ...brandingMetadata(branding, locale), title: { absolute: `${title} - ${branding.name}` } };
}

export default async function OrganizationsPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  if (session.user.mustChangePassword) redirect("/account/change-password");
  if (session.user.isServerAdmin || session.dedicated || session.impersonation) redirect("/");
  const [me, branding, theme] = await Promise.all([fetchServerMe(), getBranding("host"), getRequestTheme()]);
  const choices = me ? availableOrganizations(me) : null;
  if (choices?.length === 0) redirect("/apps");
  return (
    <BrandingProvider branding={branding}>
      <div data-theme={theme} data-accent={branding.accent}>
        <AuthFrame>
          <OrganizationPicker choices={choices} activeId={session.activeOrgId} csrfToken={session.csrfToken} />
        </AuthFrame>
      </div>
    </BrandingProvider>
  );
}
