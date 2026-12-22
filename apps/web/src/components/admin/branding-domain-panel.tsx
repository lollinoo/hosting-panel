"use client";

import { useId, useRef, useState } from "react";
import { BrandingDomainInputSchema, BrandingDomainSchema, type BrandingDomainDto } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPill } from "@/components/ui/status-pill";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { formatZonedDate } from "@/lib/admin-alerts";
import { keyedSend } from "@/lib/keyed-send";

export function BrandingDomainPanel({ initial: domain, onChange, endpoint, csrfToken }: {
  initial?: BrandingDomainDto | null;
  onChange: (domain: BrandingDomainDto | null) => void;
  endpoint: string;
  csrfToken: string;
}) {
  const m = useMessages();
  const t = m.admin.branding.domain;
  const id = useId();
  const keys = useRef<Record<string, string>>({});
  const [hostname, setHostname] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(method: "PUT" | "POST" | "DELETE") {
    if (busy) return;
    const input = BrandingDomainInputSchema.safeParse({ hostname });
    if (method === "PUT" && !input.success) return setError(t.invalid);
    const url = endpoint + "/domain" + (method === "POST" ? "/verify" : "");
    setBusy(true);
    setError(null);
    const body = method === "PUT" ? input.data : method === "DELETE" ? { txtValue: domain?.txtValue } : undefined;
    const result = await keyedSend(keys.current, csrfToken, method, method, url, body);
    setBusy(false);
    setConfirm(false);
    if (!result.ok) return setError(result.code === "RESOURCE_LOCKED" ? m.admin.branding.conflict : errorMessage(m, result.code));
    const parsed = BrandingDomainSchema.nullable().safeParse((result.data as { data?: unknown } | null)?.data);
    if (!parsed.success) return setError(m.errors.generic);
    onChange(parsed.data);
    setHostname("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
        <CardDescription>{t.help}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {domain === undefined ? (
          <p role="alert" className="text-body text-down">{m.errors.generic}</p>
        ) : domain === null ? (
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-full max-w-sm space-y-1.5">
              <Label htmlFor={id}>{t.hostname}</Label>
              <Input id={id} placeholder={t.placeholder} value={hostname} disabled={busy} maxLength={253}
                onChange={(e) => setHostname(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void send("PUT");
                  }
                }} />
            </div>
            <Button type="button" variant="outline" disabled={busy || !hostname} onClick={() => void send("PUT")}>
              {t.configure}
            </Button>
          </div>
        ) : (
          <>
            <div role="status" className="flex flex-wrap items-center gap-2">
              <span className="wrap-anywhere font-medium">{domain.hostname}</span>
              <StatusPill tone={domain.status === "active" ? "ok" : domain.status === "pending" ? "busy" : "warn"}>
                {t.status[domain.status]}
              </StatusPill>
              {domain.problem && <p className="w-full text-body text-warn">{t.problem[domain.problem]}</p>}
            </div>
            <p className="max-w-prose text-body text-muted">{t.instructions}</p>
            <dl className="space-y-2 rounded-md border border-border bg-surface-2 p-3 font-mono text-caption">
              {[[domain.hostname, "A", domain.target], [domain.txtName, "TXT", domain.txtValue]].map(([host, kind, value]) => (
                <div key={kind} className="grid gap-1 wrap-anywhere sm:grid-cols-2 sm:gap-4">
                  <dt>{kind} · {host}</dt>
                  <dd className="select-all">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="space-y-1 text-caption text-muted">
              {domain.checkedAt && <p>{format(t.checked, { date: formatZonedDate(domain.checkedAt, m.common.dateLocale) })}</p>}
              {domain.expiresAt && <p>{format(t.expires, { date: formatZonedDate(domain.expiresAt, m.common.dateLocale) })}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => void send("POST")}>{t.verify}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirm(true)}>{t.disable}</Button>
            </div>
            <Dialog open={confirm} onOpenChange={setConfirm}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{t.disable}</DialogTitle>
                  <DialogDescription>{format(t.confirm, { host: domain.hostname })}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>{m.common.cancel}</Button>
                  <Button type="button" variant="destructive" disabled={busy} onClick={() => void send("DELETE")}>{t.disable}</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        )}
        {error && <Alert variant="destructive" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
      </CardContent>
    </Card>
  );
}
