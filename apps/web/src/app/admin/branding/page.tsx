import { redirect } from "next/navigation";
import type { BrandingDomainDto, CustomerBrandingEditorDto, OrganizationSummaryDto } from "@hosting-panel/contracts";
import { BrandingForm } from "@/components/admin/branding-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/ui/page-header";
import { LinkTabs } from "@/components/ui/tabs";
import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { isValidPathSegment } from "@/lib/bff-guard";
import { pageTitle } from "@/lib/page-title";
import { fetchServerAdminBranding, fetchServerAdminMailRelay, serverGet } from "@/lib/server-api";
import { getServerSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";
export const generateMetadata = () => pageTitle((m) => m.admin.branding.title);

type Query = { scope?: string; orgId?: string; tab?: string };

export default async function AdminBrandingPage({ searchParams }: { searchParams?: Promise<Query> } = {}) {
  const session = await getServerSession();
  if (!session) redirect("/login");
  const { scope, orgId, tab } = (await searchParams) ?? {};
  const customer = scope === "customer" || orgId !== undefined;
  const valid = typeof orgId === "string" && isValidPathSegment(orgId);
  const path = `v1/admin/branding/customers/${orgId}`;
  const [m, global, list, selected, domain, mail] = await Promise.all([
    getRequestLocale().then(getMessages),
    customer ? null : fetchServerAdminBranding(),
    customer ? serverGet<Pick<OrganizationSummaryDto, "id" | "name">[]>("v1/admin/branding/customers") : null,
    valid ? serverGet<CustomerBrandingEditorDto>(path) : null,
    valid ? serverGet<BrandingDomainDto | null>(`${path}/domain`) : null,
    !customer || valid ? fetchServerAdminMailRelay() : null,
  ]);
  const t = m.admin.branding;
  const customers = new Map(list?.ok ? list.data.map((entry) => [entry.id, entry.name]) : []);
  const editor = selected?.ok && valid && customers.has(orgId) ? selected.data : undefined;
  const branding = editor?.branding ?? global;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <div className="flex flex-wrap items-center gap-4">
        <LinkTabs label={t.scope} items={[
          { href: "/admin/branding", label: t.global, current: !customer },
          { href: "/admin/branding?scope=customer", label: t.customer, current: customer },
        ]} />
        {list?.ok && (
          <form action="/admin/branding" method="get" className="flex max-w-full flex-wrap items-center gap-2">
            <Label htmlFor="branding-org">{t.organization}</Label>
            <NativeSelect key={orgId} id="branding-org" name="orgId" defaultValue={editor ? orgId : ""} required
              wrapperClassName="w-full sm:w-64">
              <option value="" disabled>{t.chooseOrganization}</option>
              {Array.from(customers, ([id, name]) => <option key={id} value={id}>{name}</option>)}
            </NativeSelect>
            <Button type="submit" variant="outline" disabled={!customers.size}>{t.open}</Button>
          </form>
        )}
      </div>
      {branding ? (
        <BrandingForm
          key={orgId ?? "global"}
          csrfToken={session.csrfToken}
          initial={branding}
          editor={editor}
          orgId={orgId}
          customerName={orgId && customers.get(orgId)}
          domain={domain?.ok ? domain.data : undefined}
          openDomain={tab === "domain"}
          mailConfigured={Boolean(mail?.configured && mail?.applied)}
          adminEmail={session.user.email}
        />
      ) : list?.ok && orgId === undefined ? (
        <p className="text-body text-muted">{customers.size ? t.chooseOrganization : t.noCustomers}</p>
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{m.errors.generic}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
