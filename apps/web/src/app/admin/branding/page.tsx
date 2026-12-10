import { redirect } from "next/navigation";
import { BrandingCatalog } from "@/components/admin/branding-catalog";
import { BrandingForm } from "@/components/admin/branding-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminBranding } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.branding.title);

/** The administrator's Branding page: the panel's name and accent colour, with a preview in both themes. */
export default async function AdminBrandingPage() {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const [m, branding] = await Promise.all([getRequestLocale().then(getMessages), fetchServerAdminBranding()]);
  const t = m.admin.branding;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {branding ? (
        <BrandingCatalog
          initial={branding}
          brandingForm={<BrandingForm csrfToken={session.csrfToken} initial={branding} />}
        />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.errors.generic}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
