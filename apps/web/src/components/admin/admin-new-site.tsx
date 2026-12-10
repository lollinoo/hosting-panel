"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SITE_LIMIT_REACHED_REASON, type CustomerSiteTypeDto } from "@hosting-panel/contracts";
import { OwnerSelect, type Customers } from "@/components/admin/change-owner-dialog";
import { createErrorView } from "@/components/customer/new-site";
import type { SiteFormBody } from "@/components/customer/site-form";
import { SiteTypeChooser } from "@/components/customer/site-type-chooser";
import { SiteWizard, type SiteWizardSubmitResult } from "@/components/customer/site-wizard";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { randomUuid } from "@/lib/random-uuid";
import { renewKeyAfter } from "@/lib/site-setup";

/**
 * Administrator WordPress creation wizard (`/admin/sites/new/wordpress`): reuses the customer's 5-step SiteWizard
 * with an owner selector (existing customer or unassigned) and posts to `POST /api/admin/sites`.
 */
export function AdminNewSite({
  customers,
  csrfToken,
  siteTypes,
  noSiteTypes = false,
  initialTypeId,
}: {
  customers: Customers;
  csrfToken: string;
  siteTypes: readonly CustomerSiteTypeDto[];
  noSiteTypes?: boolean;
  initialTypeId?: string | null;
}) {
  const m = useMessages();
  const t = m.admin.sites;
  const router = useRouter();
  const idempotencyKey = useRef(randomUuid());
  const [owner, setOwner] = useState(customers.length === 1 ? customers[0]!.organizationId : "");
  const [typeId, setTypeId] = useState<string | null>(initialTypeId ?? siteTypes[0]?.id ?? null);
  const selected = siteTypes.find((type) => type.id === typeId) ?? siteTypes[0] ?? null;
  const selectedCustomer = customers.find((c) => c.organizationId === owner) ?? null;

  async function submit(form: SiteFormBody): Promise<SiteWizardSubmitResult> {
    const body = {
      ...form,
      ...(selected ? { templateId: selected.id } : {}),
      ownerOrganizationId: owner || null,
    };
    try {
      const res = await fetch("/api/admin/sites", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": idempotencyKey.current },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202) {
        router.push("/admin/sites");
        router.refresh();
        return { ok: true };
      }
      const details = (data?.error?.details as { field?: string; reason?: string }[] | undefined) ?? [];
      const code = refusalCode(data?.error?.code as string | undefined, details[0]?.reason);
      const view = createErrorView(m, code, details, selected !== null, selected?.parameters.map((p) => p.key));
      if (view.refresh) router.refresh();
      const known = renewKeyAfter(res.status);
      if (known) idempotencyKey.current = randomUuid();
      const error =
        !known
          ? m.apps.wizard.createUnknown
          : code === "QUOTA_EXCEEDED" && details[0]?.reason === SITE_LIMIT_REACHED_REASON
            ? t.limitReached
            : view.error;
      return {
        ok: false,
        error,
        fieldErrors: known ? view.fieldErrors : {},
        unknown: !known,
      };
    } catch {
      return { ok: false, error: m.apps.wizard.createUnknown, fieldErrors: {}, unknown: true };
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title={t.createTitle} subtitle={t.createHint} />
      <div className="max-w-3xl space-y-6">
        {noSiteTypes ? (
          <Alert variant="warning" role="status">
            <AlertDescription>{m.site.create.noSiteTypes}</AlertDescription>
          </Alert>
        ) : (
          <SiteWizard
            onSubmit={submit}
            siteType={selected}
            backHref="/admin/sites/new"
            appsHref="/admin/sites"
            extraConfigureFields={<OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />}
            extraSummaryRows={
              <>
                <dt className="font-medium text-foreground">{t.owner}</dt>
                <dd>{selectedCustomer ? format(t.customerOption, { name: selectedCustomer.name, email: selectedCustomer.ownerEmail }) : t.unassigned}</dd>
              </>
            }
            siteTypeChooser={siteTypes.length > 1 ? <SiteTypeChooser siteTypes={siteTypes} value={selected?.id ?? null} onChange={setTypeId} /> : undefined}
          />
        )}
      </div>
    </div>
  );
}
