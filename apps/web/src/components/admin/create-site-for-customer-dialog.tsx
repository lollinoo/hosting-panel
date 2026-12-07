"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { DOMAIN_HELD_REASON } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { OwnerSelect, adminSiteErrorText, type Customers } from "@/components/admin/change-owner-dialog";
import { createErrorView } from "@/components/customer/new-site";
import { SiteForm, type SiteFormBody } from "@/components/customer/site-form";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

export function CreateSiteForCustomerDialog({ customers, csrfToken }: { customers: Customers; csrfToken: string }) {
  const m = useMessages();
  const t = m.admin.sites;
  const router = useRouter();
  const keys = React.useRef<Record<string, string>>({});
  const [open, setOpen] = React.useState(false);
  const [owner, setOwner] = React.useState(customers.length === 1 ? customers[0]!.organizationId : "");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});

  async function submit(body: SiteFormBody) {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    const sent = await keyedSend(keys.current, csrfToken, "create", "POST", "/api/admin/sites", {
      ...body,
      ownerOrganizationId: owner || null,
    });
    setBusy(false);
    if (!sent.ok) {
      if (sent.code === "VALIDATION_ERROR") {
        // A refusal that names fields gets each one's own sentence under its control, as the customer's form does; one naming a field
        // the form does not show (the owner) or none at all is left to the sentence that names the form's fields itself.
        const view = createErrorView(m, sent.code, (sent.fields ?? []).map((field) => ({ field })));
        setFieldErrors(view.fieldErrors);
        return setError(view.error === null ? null : t.createInvalid);
      }
      return setError(sent.code === "DOMAIN_CONFLICT" ? (sent.reason === DOMAIN_HELD_REASON ? m.site.create.domainHeld : m.site.create.domainConflict) : adminSiteErrorText(m, sent));
    }
    setOpen(false);
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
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
          extraFields={<OwnerSelect id="create-owner" value={owner} onChange={setOwner} customers={customers} />}
        />
      </DialogContent>
    </Dialog>
  );
}
