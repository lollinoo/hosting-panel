"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { COMPANY_NAME_FIELD, EMAIL_CHANGE_EXPIRY_MINUTES, type ChangeRequestDto, type PendingEmailChangeDto } from "@hosting-panel/contracts";
import { LocalTime } from "@/components/shared/local-time";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/facts";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage, format, type Messages } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { ChangeComparison } from "./change-comparison";

type Field = ChangeRequestDto["field"];

export function changeLabel(m: Messages, field: Field) {
  return m.account.details[field === COMPANY_NAME_FIELD ? "company" : field];
}

function useChangePost(csrfToken: string) {
  const router = useRouter();
  const m = useMessages();
  const t = m.account.details;
  const proof = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(path: string, body?: object) {
    if (busy) return;
    if (proof.current) proof.current.value = "";
    setBusy(true);
    setError("");
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        router.refresh();
        return true;
      }
      const data = await res.json().catch(() => null);
      const reason: string | undefined = data?.error?.details?.[0]?.reason;
      const code = refusalCode(data?.error?.code, reason);
      if (code === "INVALID_CREDENTIALS") return setError(body && "password" in body ? m.account.currentPasswordWrong : m.errors.TOTP_INVALID);
      if (code === "RATE_LIMITED") return setError(t.rateLimit);
      if (code === "RESOURCE_LOCKED" || code === "NOT_FOUND") {
        router.refresh();
        return setError(m.account.requests.stale);
      }
      if (code === "MAIL_RELAY_UNAVAILABLE") return setError(t.mailUnavailable);
      if (code === "VALIDATION_ERROR") {
        if (reason === "email_expired") router.refresh();
        if (reason === "email_taken" || reason === "email_unchanged" || reason === "email_expired") return setError(t[reason]);
      }
      setError(errorMessage(m, code));
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, setError, proof, send };
}

function ChangeProof({ totp, proof, busy }: { totp: boolean; proof: React.RefObject<HTMLInputElement | null>; busy: boolean }) {
  const m = useMessages();
  return (
    <div className="space-y-1.5">
      <Label htmlFor="change-proof">{totp ? m.login.totp : m.account.currentPassword}</Label>
      {totp ? (
        <>
          <Input id="change-proof" ref={proof} name="code" autoComplete="one-time-code" inputMode="numeric"
            pattern="[0-9]{6}" maxLength={6} required disabled={busy} aria-describedby="change-code-help" />
          <p className="text-caption text-muted" id="change-code-help">{m.account.details.tokenHint}</p>
        </>
      ) : (
        <Input id="change-proof" ref={proof} type="password" autoComplete="current-password" name="password" maxLength={1024} required disabled={busy} />
      )}
    </div>
  );
}

function Reason({ label, busy }: { label: string; busy: boolean }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="change-reason">{label}</Label>
      <Textarea id="change-reason" name="reason" maxLength={500} required disabled={busy} />
    </div>
  );
}

export function RequestForm({ csrfToken, field, current, organizationId, totpEnabled, onDone }: {
  csrfToken: string; field: Field; current: string; organizationId?: string; totpEnabled: boolean; onDone: () => void;
}) {
  const m = useMessages();
  const t = m.account.details;
  const r = m.account.requests;
  const { busy, error, setError, proof, send } = useChangePost(csrfToken);
  const [review, setReview] = useState<{ value: string; reason: string } | null>(null);
  const email = field === "email";

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const raw = String(form.get("value") ?? "").trim();
    const value = email ? raw.toLowerCase() : raw;
    const reason = String(form.get("reason") ?? "").trim();
    if (!value || value === (email ? current.toLowerCase() : current)) return setError(r.unchanged);
    if (!reason) return setError(r.invalidReason);
    if (review?.value !== value || review.reason !== reason) {
      setError("");
      return setReview({ value, reason });
    }
    const credentials = totpEnabled ? { code: form.get("code") } : { password: form.get("password") };
    if (await send("/api/account/change-requests", { field, value, reason, organizationId, ...credentials })) onDone();
  }

  return (
    <form className="space-y-4" onSubmit={submit} onChange={() => setError("")}>
      <p className="text-body">{field === COMPANY_NAME_FIELD ? r.company : r.shared} {r.reviewHint}</p>
      {email && <p className="text-body text-muted">
        {totpEnabled ? t.newOnly : t.both} {format(t.expiry, { minutes: EMAIL_CHANGE_EXPIRY_MINUTES })}
      </p>}
      <div hidden={!!review} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="change-value">{email ? t.newEmail : changeLabel(m, field)}</Label>
          <Input id="change-value" name="value" type={email ? "email" : "text"} defaultValue={email ? "" : current}
            autoComplete="off" maxLength={email ? 254 : 120} required disabled={busy} />
        </div>
        <Reason label={r.reason} busy={busy} />
      </div>
      {review && (
        <>
          <div role="status" className="space-y-3">
            <ChangeComparison previousValue={current} value={review.value} />
            <p className="wrap-anywhere whitespace-pre-wrap text-body">{review.reason}</p>
          </div>
          <ChangeProof totp={totpEnabled} proof={proof} busy={busy} />
        </>
      )}
      {error && <p role="alert" className="text-caption text-down">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {review && <Button type="button" variant="outline" disabled={busy} onClick={() => { setError(""); setReview(null); }}>{t.edit}</Button>}
        <Button type="submit" disabled={busy}>{review ? r.send : r.review}</Button>
      </div>
    </form>
  );
}

export function RequestDetails({ request, csrfToken, admin, pending, onDone }: {
  request: ChangeRequestDto; csrfToken: string; admin: boolean; pending?: PendingEmailChangeDto | null; onDone: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const r = m.account.requests;
  const t = m.account.details;
  const { busy, error, setError, proof, send } = useChangePost(csrfToken);
  const [choice, setChoice] = useState<"approve" | "reject" | null>(null);
  const [resent, setResent] = useState(false);
  const id = encodeURIComponent(request.id);
  const email = request.field === "email";
  const verifying = request.status === "verifying";
  const mailbox = verifying && pending?.email === request.value ? pending : null;
  const open = request.status === "pending" || verifying;
  const deciding = admin && request.status === "pending";

  async function decide(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deciding || !choice) return;
    const form = new FormData(event.currentTarget);
    const reason = String(form.get("reason") ?? "").trim();
    if (choice === "reject" && !reason) return setError(r.invalidReason);
    const body = choice === "reject" ? { decision: choice, reason } : { decision: choice, code: email ? form.get("code") : undefined };
    if (await send(`/api/admin/change-requests/${id}/decision`, body)) onDone();
  }

  async function cancel() {
    if (await send(`/api/account/change-requests/${id}/cancel`)) onDone();
  }

  async function resend() {
    setResent(false);
    if (mailbox && await send("/api/account/email-change/resend", { id: mailbox.id })) setResent(true);
  }

  return (
    <div className="space-y-4 wrap-anywhere text-body">
      {admin && (
        <Facts items={[
          { label: m.admin.users.colName, value: request.userName ?? request.userId, context: request.userName && request.userId },
          ...(request.organizationId ? [{ label: t.company, value: request.organizationName, context: request.organizationId }] : []),
        ]} />
      )}
      {open && <p>{request.field === COMPANY_NAME_FIELD ? r.company : r.shared}</p>}
      {request.previousValue !== null && request.value !== null
        ? <ChangeComparison previousValue={request.previousValue} value={request.value} />
        : <p className="text-muted">{r.removed}</p>}
      {request.reason && <p className="whitespace-pre-wrap"><strong className="block">{r.reason}</strong>{request.reason}</p>}
      {request.rejectionReason && <p className="whitespace-pre-wrap"><strong className="block">{r.rejection}</strong>{request.rejectionReason}</p>}
      <div className="space-y-1 text-caption text-muted">
        <p><LocalTime iso={request.createdAt} locale={locale} sentence={r.submitted} /></p>
        {request.verifiedAt && <p><LocalTime iso={request.verifiedAt} locale={locale} sentence={r.verified} /></p>}
        {open && request.expiresAt && <p><LocalTime iso={request.expiresAt} locale={locale} sentence={t.expires} /></p>}
        {request.closedAt && <p><LocalTime iso={request.closedAt} locale={locale} sentence={r.closed} /></p>}
        {admin && request.reviewerId && <p>{r.reviewer} · {request.reviewerName} <span className="font-mono">{request.reviewerId}</span></p>}
      </div>
      {!admin && mailbox && (
        <p>{!mailbox.needsCurrent ? t.newOnly : !mailbox.needsNew ? t.current : t.both} {format(t.expiry, { minutes: EMAIL_CHANGE_EXPIRY_MINUTES })}</p>
      )}
      {!admin && open && (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={cancel}>{t.cancel}</Button>
          {mailbox && <Button type="button" disabled={busy} onClick={resend}>{t.resend}</Button>}
        </div>
      )}
      {deciding && (!choice ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => setChoice("reject")}>{r.reject}</Button>
          <Button type="button" onClick={() => setChoice("approve")}>{r.approve}</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={decide} onChange={() => setError("")}>
          {choice === "reject" ? <Reason label={r.rejection} busy={busy} /> : email && (
            <>
              <p>{r.emailWarning}</p>
              <ChangeProof totp proof={proof} busy={busy} />
            </>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => { setChoice(null); setError(""); }}>{m.common.cancel}</Button>
            <Button type="submit" disabled={busy}>{choice === "approve" ? r.confirmApproval : r.confirmRejection}</Button>
          </div>
        </form>
      ))}
      {resent && <p role="status" className="text-ok">{t.resent}</p>}
      {error && <p role="alert" className="text-caption text-down">{error}</p>}
    </div>
  );
}
