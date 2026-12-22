"use client";

import * as React from "react";
import { ImpersonationDtoSchema, StartImpersonationSchema, type AdminUserDto, type ImpersonationDto } from "@hosting-panel/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { visitPrefix } from "@/lib/impersonation";

export function ImpersonationDialog({
  user,
  csrfToken,
  onClose,
}: {
  user: AdminUserDto;
  csrfToken: string;
  onClose: (visit?: ImpersonationDto) => void;
}) {
  const m = useMessages();
  const t = m.admin.users.impersonation;
  const memberships = user.memberships ?? [];
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const code = React.useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const input = StartImpersonationSchema.safeParse({
      userId: user.id,
      organizationId: form.get("organizationId"),
      reason: form.get("reason"),
      note: String(form.get("note") ?? "").trim() || undefined,
      code: form.get("code"),
    });
    if (!input.success) return setError(m.errors.VALIDATION_ERROR);

    // Open during the gesture so a blocked tab never starts a session.
    const tab = window.open("", "_blank");
    if (!tab) return setError(m.site.database.phpmyadmin.popupBlocked);
    tab.opener = null;
    setBusy(true);
    setError(null);
    if (code.current) code.current.value = "";
    try {
      const res = await fetch("/api/admin/impersonation", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(input.data),
      });
      const body = await res.json().catch(() => null);
      const visit = ImpersonationDtoSchema.safeParse(body?.data);
      if (!res.ok || !visit.success || visit.data.userId !== user.id || visit.data.organizationId !== input.data.organizationId) {
        tab.close();
        const reason = refusalCode(body?.error?.code, body?.error?.details?.[0]?.reason);
        if (reason === "TOTP_INVALID") return setError(m.admin.terminal.errors.TOTP_INVALID);
        return setError(res.status === 409 ? t.conflict : errorMessage(m, reason));
      }
      onClose(visit.data);
      if (!tab.closed) tab.location.replace(`${visitPrefix(visit.data)}/apps`);
    } catch {
      tab.close();
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" onCloseAutoFocus={returnFocusToRowActions}>
        <DialogHeader>
          <DialogTitle>{t.enter}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{format(t.hint, { name: user.name, email: user.email })}</DialogDescription>
        </DialogHeader>
        <form className="min-w-0 space-y-4" onSubmit={submit}>
          <div className="space-y-1.5">
            <Label htmlFor="visit-org">{t.organization}</Label>
            <NativeSelect id="visit-org" name="organizationId" required defaultValue={memberships.length === 1 ? memberships[0]!.organizationId : ""}>
              {memberships.length !== 1 && <option value="" disabled>{t.chooseOrganization}</option>}
              {memberships.map((org) => (
                <option key={org.organizationId} value={org.organizationId}>{org.organizationName}</option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="visit-reason">{t.reason}</Label>
            <NativeSelect id="visit-reason" name="reason" required defaultValue="">
              <option value="" disabled>{t.chooseReason}</option>
              {StartImpersonationSchema.shape.reason.options.map((reason) => (
                <option key={reason} value={reason}>{t.reasons[reason]}</option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="visit-note">{t.note}</Label>
            <Input id="visit-note" name="note" maxLength={300} autoComplete="off" aria-describedby="visit-note-hint" />
            <p id="visit-note-hint" className="text-caption text-muted">{t.noteHint}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="visit-code">{t.code}</Label>
            <Input id="visit-code" ref={code} name="code" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" required aria-describedby="visit-code-hint" />
            <p id="visit-code-hint" className="text-caption text-muted">{m.admin.terminal.codeOnce}</p>
          </div>
          {error && <p role="alert" className="text-body text-down">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onClose()}>{m.common.cancel}</Button>
            <Button type="submit" disabled={busy}>{t.enter}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
