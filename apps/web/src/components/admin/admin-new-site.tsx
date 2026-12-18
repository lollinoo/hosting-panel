"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SITE_LIMIT_REACHED_REASON, type CustomerSiteTypeDto, type HostDto, type NodePoolDto } from "@hosting-panel/contracts";
import { OwnerSelect, type Customers } from "@/components/admin/change-owner-dialog";
import {
  SitePlacementSelect,
  formatSitePlacementSummary,
  isSitePlacementError,
  parseSitePlacementValue,
  shouldShowSitePlacement,
} from "@/components/admin/site-placement-select";
import { createErrorView } from "@/components/customer/new-site";
import type { SiteFormBody } from "@/components/customer/site-form";
import { SiteTypeChooser } from "@/components/customer/site-type-chooser";
import { SiteWizard, type SiteWizardSubmitResult } from "@/components/customer/site-wizard";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { formatAdminErrorText, hasFieldError, resolveAdminApiError } from "@/lib/admin-api-error";
import { refusalCode } from "@/lib/csrf-stale";
import { randomUuid } from "@/lib/random-uuid";
import { renewKeyAfter } from "@/lib/site-setup";

/**
 * Administrator WordPress creation wizard (`/admin/sites/new/wordpress`): reuses the customer's 5-step SiteWizard
 * with an owner selector (existing customer or unassigned), an optional multi-node placement selector, and posts
 * to `POST /api/admin/sites`.
 */
export function AdminNewSite({
  customers,
  csrfToken,
  siteTypes,
  noSiteTypes = false,
  initialTypeId,
  hosts = [],
  nodePools = [],
}: {
  customers: Customers;
  csrfToken: string;
  siteTypes: readonly CustomerSiteTypeDto[];
  noSiteTypes?: boolean;
  initialTypeId?: string | null;
  hosts?: readonly HostDto[];
  nodePools?: readonly NodePoolDto[];
}) {
  const m = useMessages();
  const t = m.admin.sites;
  const router = useRouter();
  const idempotencyKey = useRef(randomUuid());
  const [owner, setOwner] = useState(customers.length === 1 ? customers[0]!.organizationId : "");
  const [typeId, setTypeId] = useState<string | null>(initialTypeId ?? siteTypes[0]?.id ?? null);
  const [placement, setPlacement] = useState("");
  const [placementError, setPlacementError] = useState<string | null>(null);
  const selected = siteTypes.find((type) => type.id === typeId) ?? siteTypes[0] ?? null;
  const selectedCustomer = customers.find((c) => c.organizationId === owner) ?? null;
  const showPlacement = shouldShowSitePlacement(hosts);

  async function submit(form: SiteFormBody): Promise<SiteWizardSubmitResult> {
    setPlacementError(null);
    const body = {
      ...form,
      ...(selected ? { templateId: selected.id } : {}),
      ...parseSitePlacementValue(placement),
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
      const details = (data?.error?.details as { field?: string; reason?: string; message?: string }[] | undefined) ?? [];
      const code = refusalCode(data?.error?.code as string | undefined, details[0]?.reason);
      const view = createErrorView(m, code, details, selected !== null, selected?.parameters.map((p) => p.key));
      const placementTargetMissing = details.some((d) => d.reason === "host_not_found" || d.reason === "node_pool_not_found");
      if (view.refresh || placementTargetMissing) router.refresh();
      const known = renewKeyAfter(res.status) || code === "NODE_TUNNEL_OFFLINE";
      if (known) idempotencyKey.current = randomUuid();

      if (known && isSitePlacementError(code, details)) {
        const resolved = resolveAdminApiError(m, data);
        const errorText = formatAdminErrorText(resolved);
        const placementFieldKey =
          hasFieldError(resolved, "nodePoolId") ||
          details.some((d) => d.field === "nodePoolId") ||
          placement.startsWith("pool:")
            ? "nodePoolId"
            : "hostId";
        const fieldText = resolved.fieldErrors.hostId ?? resolved.fieldErrors.nodePoolId ?? errorText;
        setPlacementError(fieldText);
        return {
          ok: false,
          error: errorText,
          fieldErrors: { ...view.fieldErrors, [placementFieldKey]: fieldText },
          unknown: false,
        };
      }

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
            extraConfigureFields={
              showPlacement ? (
                <>
                  <OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />
                  <SitePlacementSelect
                    id="create-placement"
                    value={placement}
                    onChange={(next) => {
                      setPlacement(next);
                      setPlacementError(null);
                    }}
                    hosts={hosts}
                    nodePools={nodePools}
                    error={placementError}
                  />
                </>
              ) : (
                <OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />
              )
            }
            extraSummaryRows={
              <>
                <dt className="font-medium text-foreground">{t.owner}</dt>
                <dd>{selectedCustomer ? format(t.customerOption, { name: selectedCustomer.name, email: selectedCustomer.ownerEmail }) : t.unassigned}</dd>
                {showPlacement && (
                  <>
                    <dt className="font-medium text-foreground">{t.placementSummaryLabel}</dt>
                    <dd>{formatSitePlacementSummary(placement, hosts, nodePools, t.placementAuto)}</dd>
                  </>
                )}
              </>
            }
            siteTypeChooser={siteTypes.length > 1 ? <SiteTypeChooser siteTypes={siteTypes} value={selected?.id ?? null} onChange={setTypeId} /> : undefined}
          />
        )}
      </div>
    </div>
  );
}
