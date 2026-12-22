import { notFound, redirect } from "next/navigation";
import { getCustomerContext } from "@/app/(customer)/sites/data";
import { BrandingForm } from "@/components/admin/branding-form";
import { PageHeader } from "@/components/ui/page-header";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { pageTitle } from "@/lib/page-title";
import { fetchServerOwnerBranding } from "@/lib/server-api";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.branding.title);

export default async function AccountBrandingPage() {
  const { session, orgId, orgName, owner } = await getCustomerContext();
  if (session.impersonation) redirect("/admin/users");
  if (!owner || !orgId || session.user.isServerAdmin) notFound();
  const [m, editor] = await Promise.all([getRequestLocale().then(getMessages), fetchServerOwnerBranding(orgId)]);
  if (!editor || !(editor.delegation.identity || editor.delegation.access)) notFound();
  const t = m.admin.branding;
  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={orgName ?? undefined} />
      <p className="text-body text-muted">{t.ownerHelp}</p>
      <BrandingForm key={orgId} csrfToken={session.csrfToken} initial={editor.branding} editor={editor} orgId={orgId} />
    </div>
  );
}
