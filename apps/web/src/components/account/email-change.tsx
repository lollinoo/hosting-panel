"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { EMAIL_CHANGE_EXPIRY_MINUTES, type AdminUserDto, type PendingEmailChangeDto } from "@hosting-panel/contracts";
import { LocalTime } from "@/components/shared/local-time";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorMessage, format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";

type EmailProps = { csrfToken: string } & (
  | { user: AdminUserDto; pending?: never; totpEnabled?: never }
  | { user?: never; pending: PendingEmailChangeDto | null; totpEnabled: boolean }
);

export function EmailChange({ csrfToken, user, pending, totpEnabled }: EmailProps) {
  const locale = useLocale();
  const m = useMessages();
  const t = m.account.details;
  const admin = m.admin.users.details;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const proof = useRef<HTMLInputElement>(null);
  const correction = user?.role === "customer";
  const codeRequired = !!user || pending?.needsApproval || totpEnabled;
  if (user?.role === "server_admin" && user.status !== "active") {
    return <p className="text-body text-muted">{t.email_disabled}</p>;
  }

  async function send(action: "" | "/approve" | "/cancel" | "/resend", body: object, success: string) {
    if (busy) return;
    if (proof.current) proof.current.value = "";
    setBusy(true);
    setNotice("");
    setError("");
    const base = user ? `/api/admin/users/${encodeURIComponent(user.id)}` : "/api/account";
    try {
      const res = await fetch(`${base}/email-change${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const reason: string | undefined = data?.error?.details?.[0]?.reason;
        const code = refusalCode(data?.error?.code, reason);
        if (code === "INVALID_CREDENTIALS") return setError(codeRequired ? m.errors.TOTP_INVALID : m.account.currentPasswordWrong);
        if (code === "RATE_LIMITED") return setError(t.rateLimit);
        if (code === "MAIL_RELAY_UNAVAILABLE") {
          if (pending) router.refresh();
          return setError(t.mailUnavailable);
        }
        if (code === "VALIDATION_ERROR") {
          if (reason === "email_expired") router.refresh();
          if (reason === "email_taken" || reason === "email_unchanged" || reason === "email_mismatch" ||
              reason === "email_expired" || reason === "email_disabled") return setError(t[reason]);
          return setError(m.login.forgot.badEmail);
        }
        return setError(errorMessage(m, code));
      }
      setNotice(success);
      router.refresh();
      return true;
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const code = fields.get("code");
    if (pending) {
      if (pending.needsApproval && await send("/approve", { id: pending.id, code }, t.sent)) form.reset();
      return;
    }
    const email = String(fields.get("email") ?? "").trim().toLowerCase();
    const confirmEmail = String(fields.get("confirmEmail") ?? "").trim().toLowerCase();
    if (correction && email !== confirmEmail) return setError(t.email_mismatch);
    const body = {
      email,
      ...(correction ? { confirmEmail } : {}),
      ...(codeRequired ? { code } : { password: fields.get("password") }),
    };
    if (await send("", body, correction ? admin.corrected : user ? admin.requested : t.sent)) form.reset();
  }

  const minutes = { minutes: EMAIL_CHANGE_EXPIRY_MINUTES };
  const needsCurrent = pending ? pending.needsCurrent : !totpEnabled;
  const mailboxHint = !needsCurrent ? t.newOnly : pending?.needsNew === false ? t.current : t.both;
  const hint = user ? format(admin.proposal, minutes) : pending?.needsApproval ? t.proposed : mailboxHint;
  const confirm = pending ? t.approve : correction ? admin.correct : user ? admin.propose : t.submit;

  return (
    <form className="space-y-4" onSubmit={submit} onChange={() => { setNotice(""); setError(""); }}>
      {pending && (
        <div className="space-y-1">
          <p className="wrap-anywhere text-body font-medium">{pending.email}</p>
          <p className="text-caption text-muted">
            <LocalTime iso={pending.expiresAt} locale={locale} sentence={t.expires} />
          </p>
        </div>
      )}
      {correction ? <Alert variant="warn">{admin.correction}</Alert> : (
        <p className="text-body text-muted">{hint} {!user && format(t.expiry, minutes)}</p>
      )}
      {!pending && (
        <div className="space-y-1.5">
          <Label htmlFor="new-email">{t.newEmail}</Label>
          <Input type="email" name="email" id="new-email" autoComplete="off" maxLength={254} required disabled={busy} />
        </div>
      )}
      {correction && (
        <div className="space-y-1.5">
          <Label htmlFor="repeat-email">{t.confirmEmail}</Label>
          <Input type="email" name="confirmEmail" id="repeat-email" autoComplete="off" maxLength={254} required disabled={busy} />
        </div>
      )}
      {(!pending || pending.needsApproval) && (codeRequired ? (
        <div className="space-y-1.5">
          <Label htmlFor="email-code">{m.login.totp}</Label>
          <Input id="email-code" ref={proof} name="code" autoComplete="one-time-code" inputMode="numeric"
            pattern="[0-9]{6}" maxLength={6} required disabled={busy} aria-describedby="email-code-help" />
          <p className="text-caption text-muted" id="email-code-help">{t.tokenHint}</p>
        </div>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="email-password">{m.account.currentPassword}</Label>
          <Input id="email-password" ref={proof} type="password" autoComplete="current-password" name="password" maxLength={1024} required disabled={busy} />
        </div>
      ))}
      {error && <p role="alert" className="text-caption text-down">{error}</p>}
      {notice && <p role="status" className="text-body text-ok">{notice}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {pending && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => send("/cancel", { id: pending.id }, t.cancelled)}>
            {t.cancel}
          </Button>
        )}
        {pending && !pending.needsApproval ? (
          <Button type="button" disabled={busy} onClick={() => send("/resend", { id: pending.id }, t.resent)}>{t.resend}</Button>
        ) : (
          <Button type="submit" disabled={busy}>{confirm}</Button>
        )}
      </div>
    </form>
  );
}
