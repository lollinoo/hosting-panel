"use client";

import { useId, useRef, useState } from "react";
import { ManualDnsResultSchema, type ManualDnsRequest, type ManualDnsResult, type TlsCertificateDto } from "@hosting-panel/contracts";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { errorMessage, format } from "@/i18n";
import { useLocale, useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";

function TxtField({ label, value }: { label: string; value: string }) {
  const id = useId();
  const t = useMessages().apps.links;
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(t.copied);
    } catch {
      setFeedback(t.copyFailed);
    }
  }
  return (
    <div>
      <FieldRow>
        <FieldRowField label={label} htmlFor={id}>
          <Input id={id} readOnly value={value} className="select-all font-mono" />
        </FieldRowField>
        <FieldRowActions>
          <Button type="button" variant="outline" aria-label={format(t.copyNamed, { label })} onClick={copy}>
            <ACTION_ICON.copy aria-hidden />{t.copy}
          </Button>
        </FieldRowActions>
      </FieldRow>
      <p className="text-caption text-muted" role="status">{feedback}</p>
    </div>
  );
}

export function ManualDnsChallenge({ url, csrfToken, disabled, routed, onStored, onApply }: {
  url: string;
  csrfToken: string;
  disabled: boolean;
  routed: boolean;
  onStored: (certificate: TlsCertificateDto) => void;
  onApply: (certificate: TlsCertificateDto) => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const t = m.admin.certificates.manualDns;
  const [result, setResult] = useState<ManualDnsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const keys = useRef<Record<string, string>>({});

  async function send(body: ManualDnsRequest) {
    setBusy(true);
    setWaiting(false);
    setError("");
    const name = body.action === "start" ? "start" : `${body.action}:${body.orderId}`;
    const res = await keyedSend(keys.current, csrfToken, name, "POST", url, body);
    setBusy(false);
    if (!res.ok) {
      if (res.code === "NOT_FOUND" || res.code === "CERTIFICATE_APPLY_FAILED") {
        setResult(null);
        setError(res.code === "NOT_FOUND" ? t.gone : t.failed);
      } else setError(errorMessage(m, res.code));
      return;
    }
    const parsed = ManualDnsResultSchema.safeParse((res.data as { data?: unknown } | null)?.data);
    if (!parsed.success) return setError(m.errors.generic);
    setResult(parsed.data);
    setWaiting(body.action === "verify" && parsed.data.status === "pending");
    if (parsed.data.status === "issued") onStored(parsed.data.certificate);
  }

  return (
    <fieldset className="min-w-0 space-y-3 border-t pt-3" disabled={busy || disabled} aria-busy={busy}>
      <legend className="sr-only">{t.title}</legend>
      <p className="text-label font-medium">{t.title}</p>
      <p className="text-caption text-muted">{t.renewal}</p>
      {error && <Alert variant="down" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
      {result?.status === "pending" ? (
        <>
          {result.record ? (
            <>
              <p>{t.publish}</p>
              <TxtField label={t.name} value={result.record.name} />
              <TxtField label={t.value} value={result.record.value} />
            </>
          ) : <p>{t.authorized}</p>}
          <p className="text-caption text-muted">{format(t.expires, {
            time: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(result.expiresAt)),
          })}</p>
          {waiting && <Alert variant="warn" role="status"><AlertDescription>{t.waiting}</AlertDescription></Alert>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => send({ action: "verify", orderId: result.orderId })}>
              {busy ? t.working : result.record ? t.verify : t.issue}
            </Button>
            <Button type="button" variant="outline" onClick={() => send({ action: "cancel", orderId: result.orderId })}>{t.cancel}</Button>
          </div>
        </>
      ) : result?.status === "issued" ? (
        <>
          <Alert variant="ok" role="status"><AlertDescription>{t.issued}</AlertDescription></Alert>
          {routed ? (
            <Button type="button" onClick={() => onApply(result.certificate)}>{t.apply}</Button>
          ) : <p>{t.unrouted}</p>}
        </>
      ) : (
        <>
          {result?.status === "cancelled" && <p role="status">{t.cancelled}</p>}
          <Button type="button" variant="outline" onClick={() => send({ action: "start" })}>{busy ? t.working : t.start}</Button>
        </>
      )}
    </fieldset>
  );
}
