"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { UpdateOrganizationAppStackLimitInputSchema } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import type { SiteLimitCustomer } from "@/components/admin/customer-site-limits";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

/** "2 applicazioni, limite 5", or "2 applicazioni, nessun limite" without a limit; "1 applicazione" for one. */
export function appStackUsageText(t: Messages["admin"]["sites"]["customers"], used: number, max: number | null): string {
  const one = used === 1;
  return max === null
    ? format(one ? t.appUsageUnlimitedOne : t.appUsageUnlimited, { used })
    : format(one ? t.appUsageOne : t.appUsage, { used, max });
}

/** The form's value as the request body wants it: "No limit" is null; what the contract would refuse is "invalid". */
export function parseAppStackLimit(input: string, unlimited: boolean): number | null | "invalid" {
  if (unlimited) return null;
  const text = input.trim();
  const parsed = UpdateOrganizationAppStackLimitInputSchema.safeParse({ maxAppStacks: /^\d+$/.test(text) ? Number(text) : text });
  return parsed.success ? parsed.data.maxAppStacks : "invalid";
}

/** One customer's multi-service applications against their limit. */
export function CustomerAppUsage({ customer }: { customer: SiteLimitCustomer }) {
  const t = useMessages().admin.sites.customers;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <span>{appStackUsageText(t, customer.appStackCount, customer.maxAppStacks)}</span>
      {customer.maxAppStacks !== null && customer.appStackCount >= customer.maxAppStacks && <Badge variant="warning">{t.full}</Badge>}
    </div>
  );
}

/** The editor of one customer's limit of multi-service applications, controlled by the caller: an item of the customer's row menu opens it. */
export function CustomerAppLimitDialog({
  customer,
  csrfToken,
  open,
  onClose,
  keys: parentKeys,
}: {
  customer: SiteLimitCustomer;
  csrfToken: string;
  open: boolean;
  onClose: () => void;
  /** The parent's kept keys: closing the dialog does not lose the key of a send that got no answer. */
  keys?: React.MutableRefObject<Record<string, string>>;
}) {
  const m = useMessages();
  const t = m.admin.sites.customers;
  const router = useRouter();
  const ownKeys = useRef<Record<string, string>>({});
  const keys = parentKeys ?? ownKeys;
  const [unlimited, setUnlimited] = useState(customer.maxAppStacks === null);
  const [value, setValue] = useState(customer.maxAppStacks === null ? "" : String(customer.maxAppStacks));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = open ? parseAppStackLimit(value, unlimited) : null;

  // Each opening starts from the stored limit.
  useEffect(() => {
    if (!open) return;
    setUnlimited(customer.maxAppStacks === null);
    setValue(customer.maxAppStacks === null ? "" : String(customer.maxAppStacks));
    setError(null);
  }, [open, customer.maxAppStacks]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const maxAppStacks = parseAppStackLimit(value, unlimited);
    if (maxAppStacks === "invalid") return setError(t.invalid);
    setBusy(true);
    setError(null);
    const orgId = customer.organizationId;
    const sent = await keyedSend(keys.current, csrfToken, `app-limit:${orgId}`, "PATCH", `/api/admin/organizations/${orgId}/app-stack-limit`, { maxAppStacks });
    setBusy(false);
    if (!sent.ok) return setError(errorMessage(m, sent.code));
    onClose();
    router.refresh();
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={save} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{format(t.appEditTitle, { name: customer.name })}</DialogTitle>
            </DialogHeader>
            <label className="flex items-center gap-2 text-body" htmlFor="app-limit-unlimited">
              <input id="app-limit-unlimited" type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} />
              {t.unlimitedLabel}
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="app-limit-max">{t.appMaxLabel}</Label>
              <Input
                id="app-limit-max"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={value}
                disabled={unlimited}
                onChange={(e) => setValue(e.target.value)}
              />
              {typeof parsed === "number" && parsed < customer.appStackCount && (
                <p role="status" className="text-body text-warn">
                  {format(customer.appStackCount === 1 ? t.appBelowUsageOne : t.appBelowUsage, {
                    name: customer.name,
                    used: customer.appStackCount,
                    max: parsed,
                  })}
                </p>
              )}
            </div>
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
                {t.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t.saving : t.save}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
