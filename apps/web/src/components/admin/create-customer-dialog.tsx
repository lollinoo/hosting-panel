"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { errorMessage, format, type Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";

const Add = ACTION_ICON.add;
const CopyIcon = ACTION_ICON.copy;

export type TempPasswordTexts = Pick<
  Messages["admin"]["users"],
  "tempFor" | "copy" | "copied" | "copyUnavailable" | "tempNote" | "tempOnce"
>;

/** Shows a temporary password once. It lives only in the caller's state: never logged or stored. */
export function TempPasswordBody({
  password,
  who,
  t: customT,
}: {
  password: string;
  who: string;
  t?: TempPasswordTexts;
}) {
  const defaultT = useMessages().admin.users;
  const t = customT ?? defaultT;
  const [copy, setCopy] = React.useState<"idle" | "done" | "unavailable">("idle");
  const fieldId = React.useId();

  async function copyPassword() {
    try {
      await navigator.clipboard.writeText(password);
      setCopy("done");
    } catch {
      setCopy("unavailable");
    }
  }

  return (
    <div className="space-y-3">
      <FieldRow columns="1fr auto">
        <FieldRowField label={format(t.tempFor, { name: who })} htmlFor={fieldId}>
          <Input id={fieldId} data-testid="temp-password" readOnly value={password} className="select-all font-mono" />
        </FieldRowField>
        <FieldRowActions>
          <Button type="button" variant="outline" onClick={copyPassword}>
            {copy === "done" ? <Check aria-hidden /> : <CopyIcon aria-hidden />}
            {copy === "done" ? t.copied : t.copy}
          </Button>
        </FieldRowActions>
      </FieldRow>
      <p role="status" className="text-caption text-down">
        {copy === "unavailable" ? t.copyUnavailable : ""}
      </p>
      <p className="text-body text-muted">
        {t.tempNote} {t.tempOnce}
      </p>
    </div>
  );
}

export function CreateCustomerDialog({ csrfToken }: { csrfToken: string }) {
  const m = useMessages();
  const t = m.admin.users;
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [organizationName, setOrganizationName] = React.useState("");
  const [ownerName, setOwnerName] = React.useState("");
  const [ownerEmail, setOwnerEmail] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [temp, setTemp] = React.useState<string | null>(null);

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next) return;
    // Closing wipes the password; refreshing then hides this button, as a customer exists.
    const created = temp !== null;
    setTemp(null);
    setOrganizationName("");
    setOwnerName("");
    setOwnerEmail("");
    setError(null);
    if (created) router.refresh();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/customer-account", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ organizationName, ownerEmail, ownerName }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && typeof body?.data?.temporaryPassword === "string") {
        setTemp(body.data.temporaryPassword);
      } else if (res.status === 409) {
        setError(t.conflict);
      } else {
        const code = refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason);
        // No field is highlighted here: the refusal is most often an email address that is already in use.
        setError(code === "VALIDATION_ERROR" ? t.administrators.invalid : errorMessage(m, code));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button>
          <Add aria-hidden />
          {t.create}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{temp ? t.tempTitle : t.createTitle}</DialogTitle>
          <DialogDescription>{temp ? t.tempOnce : t.createHint}</DialogDescription>
        </DialogHeader>
        {temp ? (
          <>
            <TempPasswordBody password={temp} who={ownerName} />
            <DialogFooter>
              <Button type="button" onClick={() => onOpenChange(false)}>
                {t.close}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="cc-org">{t.orgName}</Label>
              <Input id="cc-org" required maxLength={120} value={organizationName} onChange={(e) => setOrganizationName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cc-name">{t.ownerName}</Label>
              <Input id="cc-name" required maxLength={120} value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cc-email">{t.ownerEmail}</Label>
              <Input id="cc-email" type="email" required value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} />
            </div>
            {error && (
              <p role="alert" className="text-body text-down">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="submit" disabled={busy}>
                {t.createSubmit}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
