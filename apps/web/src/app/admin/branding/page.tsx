import { redirect } from "next/navigation";
import { BrandingForm } from "@/components/admin/branding-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminBranding, fetchServerAdminMailRelay } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.branding.title);

/** The administrator's Branding workspace: identity/assets, sign-in/footer, and email templates. */
export default async function AdminBrandingPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, branding, mailRelay] = await Promise.all([
    getRequestLocale().then(getMessages),
    fetchServerAdminBranding(),
    fetchServerAdminMailRelay(),
  ]);
  const t = m.admin.branding;
  const mailConfigured = Boolean(mailRelay?.configured && mailRelay?.applied);

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {branding ? (
        <BrandingForm
          csrfToken={session.csrfToken}
          initial={branding}
          mailConfigured={mailConfigured}
          adminEmail={session.user.email}
        />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.errors.generic}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
