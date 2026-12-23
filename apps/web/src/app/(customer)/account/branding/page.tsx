import { notFound, redirect } from "next/navigation";
import { getCustomerContext } from "@/app/(customer)/sites/data";
import { BrandingForm } from "@/components/admin/branding-form";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerOwnerBranding } from "@/lib/server-api";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.branding.title);

export default async function AccountBrandingPage() {
  const [{ session, orgId, orgName, owner, loadError }, m] = await Promise.all([
    getCustomerContext(), getRequestLocale().then(getMessages),
  ]);
  if (session.impersonation) redirect("/admin/users");
  if (session.user.isServerAdmin) notFound();
  const t = m.admin.branding;
  if (loadError) return <PageLoadError title={t.title} m={m} />;
  if (!owner || !orgId) notFound();
  const result = await fetchServerOwnerBranding(orgId);
  if (!result.ok) {
    if (result.outcome === "notFound" || result.status === 403) notFound();
    return <PageLoadError title={t.title} m={m} />;
  }
  const editor = result.data;
  if (!(editor.delegation.identity || editor.delegation.access)) notFound();
  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={orgName ?? undefined} />
      <p className="text-body text-muted">{t.ownerHelp}</p>
      <BrandingForm key={orgId} csrfToken={session.csrfToken} initial={editor.branding} editor={editor} orgId={orgId} />
    </div>
  );
}
