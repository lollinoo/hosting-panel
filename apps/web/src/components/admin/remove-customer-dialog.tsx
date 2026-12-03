"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { customerNameMatches, removeCustomerErrorMessage } from "@/lib/customer-removal";
import { keyedSend } from "@/lib/keyed-send";

/** `onConfirm` resolves to null on success or to the sentence to show; the caller decides where to go next. */
export type ConfirmRemoval = (confirmName: string) => Promise<string | null>;

/** Asks for the customer's name, and says why a removal was refused. The button waits for the exact name. */
export function RemoveCustomerForm({
  customerName,
  onConfirm,
  onCancel,
}: {
  customerName: string;
  onConfirm: ConfirmRemoval;
  onCancel: () => void;
}) {
  const t = useMessages().admin.customerRemoval;
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!customerNameMatches(typed, customerName)) return;
    setBusy(true);
    setError(null);
    const message = await onConfirm(typed);
    if (message !== null) {
      setError(message);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{format(t.title, { name: customerName })}</DialogTitle>
        <DialogDescription>{format(t.body, { name: customerName })}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="remove-customer-name">{format(t.typeName, { name: customerName })}</Label>
        <Input id="remove-customer-name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
      </div>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {t.cancel}
        </Button>
        <Button type="submit" variant="destructive" disabled={busy || !customerNameMatches(typed, customerName)}>
          {busy ? t.removing : t.confirm}
        </Button>
      </div>
    </form>
  );
}

/** The "Remove customer" action of a customer's row, with its dialog. */
export function RemoveCustomerButton({
  customer,
  csrfToken,
}: {
  customer: { organizationId: string; name: string };
  csrfToken: string;
}) {
  const m = useMessages();
  const t = m.admin.customerRemoval;
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [open, setOpen] = useState(false);

  const confirm: ConfirmRemoval = async (confirmName) => {
    const sent = await keyedSend(
      keys.current,
      csrfToken,
      `remove-customer:${customer.organizationId}:${confirmName}`,
      "DELETE",
      `/api/admin/customer-account/${customer.organizationId}`,
      { confirmName },
    );
    if (!sent.ok) return removeCustomerErrorMessage(m, sent.code, sent.reason);
    setOpen(false);
    router.refresh();
    return null;
  };

  return (
    <>
      <Button size="sm" variant="outline" aria-label={format(t.actionAria, { name: customer.name })} onClick={() => setOpen(true)}>
        {t.action}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <RemoveCustomerForm customerName={customer.name} onConfirm={confirm} onCancel={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
