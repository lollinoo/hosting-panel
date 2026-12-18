"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { DOMAIN_HELD_REASON, type HostDto, type NodePoolDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { OwnerSelect, adminSiteErrorText, type Customers } from "@/components/admin/change-owner-dialog";
import {
  SitePlacementSelect,
  isSitePlacementError,
  parseSitePlacementValue,
  shouldShowSitePlacement,
} from "@/components/admin/site-placement-select";
import { createErrorView } from "@/components/customer/new-site";
import { SiteForm, type SiteFormBody } from "@/components/customer/site-form";
import { useMessages } from "@/i18n/provider";
import { formatAdminErrorText, resolveAdminApiError } from "@/lib/admin-api-error";
import { keyedSend } from "@/lib/keyed-send";

export function CreateSiteForCustomerDialog({
  customers,
  csrfToken,
  hosts = [],
  nodePools = [],
}: {
  customers: Customers;
  csrfToken: string;
  hosts?: readonly HostDto[];
  nodePools?: readonly NodePoolDto[];
}) {
  const m = useMessages();
  const t = m.admin.sites;
  const router = useRouter();
  const keys = React.useRef<Record<string, string>>({});
  const [open, setOpen] = React.useState(false);
  const [owner, setOwner] = React.useState(customers.length === 1 ? customers[0]!.organizationId : "");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  // Kept after slot 4 so existing hook-slot tests for slots 0..4 stay invariant.
  const [placement, setPlacement] = React.useState("");
  const [placementError, setPlacementError] = React.useState<string | null>(null);
  const showPlacement = shouldShowSitePlacement(hosts);

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) {
      setPlacement("");
      setPlacementError(null);
      setError(null);
      setFieldErrors({});
    }
  }

  async function submit(body: SiteFormBody) {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    setPlacementError(null);
    const sent = await keyedSend(keys.current, csrfToken, "create", "POST", "/api/admin/sites", {
      ...body,
      ...parseSitePlacementValue(placement),
      ownerOrganizationId: owner || null,
    });
    setBusy(false);
    if (!sent.ok) {
      const details: { field?: string; reason?: string; message?: string }[] =
        sent.details && sent.details.length > 0
          ? [...sent.details]
          : (() => {
              const fallback: { field?: string; reason?: string; message?: string }[] = [];
              if (sent.field || sent.reason || sent.message) {
                fallback.push({
                  ...(sent.field ? { field: sent.field } : {}),
                  ...(sent.reason ? { reason: sent.reason } : {}),
                  ...(sent.message ? { message: sent.message } : {}),
                });
              }
              for (const field of sent.fields ?? []) {
                if (field !== sent.field) fallback.push({ field });
              }
              return fallback;
            })();
      const placementTargetMissing = details.some(
        (d) => d.reason === "host_not_found" || d.reason === "node_pool_not_found",
      );
      if (placementTargetMissing) router.refresh();
      if (isSitePlacementError(sent.code, details)) {
        if (sent.code === "NODE_TUNNEL_OFFLINE") delete keys.current.create;
        const resolved = resolveAdminApiError(m, {
          error: {
            code: sent.code,
            ...(sent.apiMessage !== undefined ? { message: sent.apiMessage } : {}),
            details,
          },
        });
        const errorText = formatAdminErrorText(resolved);
        const inlineText = resolved.fieldErrors.hostId ?? resolved.fieldErrors.nodePoolId ?? errorText;
        if (sent.code === "VALIDATION_ERROR") {
          const otherFields = [
            ...new Set([
              ...(sent.fields ?? []),
              ...details.map((d) => d.field).filter((f): f is string => typeof f === "string"),
            ]),
          ].filter((f) => f !== "hostId" && f !== "nodePoolId");
          if (otherFields.length > 0) {
            const view = createErrorView(m, sent.code, otherFields.map((field) => ({ field })));
            setFieldErrors(view.fieldErrors);
          }
        }
        setPlacementError(inlineText);
        return setError(errorText);
      }
      if (sent.code === "VALIDATION_ERROR") {
        // A refusal that names fields gets each one's own sentence under its control, as the customer's form does; one naming a field
        // the form does not show (the owner) or none at all is left to the sentence that names the form's fields itself.
        const view = createErrorView(m, sent.code, (sent.fields ?? []).map((field) => ({ field })));
        setFieldErrors(view.fieldErrors);
        return setError(view.error === null ? null : t.createInvalid);
      }
      return setError(sent.code === "DOMAIN_CONFLICT" ? (sent.reason === DOMAIN_HELD_REASON ? m.site.create.domainHeld : m.site.create.domainConflict) : adminSiteErrorText(m, sent));
    }
    setPlacement("");
    setPlacementError(null);
    setOpen(false);
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button>
          <ACTION_ICON.add aria-hidden />
          {t.create}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t.createTitle}</DialogTitle>
          <DialogDescription>{t.createHint}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <SiteForm
          onSubmit={submit}
          submitting={busy}
          fieldErrors={fieldErrors}
          extraFields={
            showPlacement ? (
              <>
                <OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />
                <SitePlacementSelect
                  id="create-placement"
                  value={placement}
                  onChange={(next) => {
                    setPlacement(next);
                    setPlacementError(null);
                    delete keys.current.create;
                  }}
                  hosts={hosts}
                  nodePools={nodePools}
                  disabled={busy}
                  error={placementError}
                />
              </>
            ) : (
              <OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />
            )
          }
        />
      </DialogContent>
    </Dialog>
  );
}
