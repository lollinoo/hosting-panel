"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { useMessages } from "@/i18n/provider";

const endpoint = "/api/admin/backups/recovery";

export function RecoveryKit({ csrfToken }: { csrfToken: string }) {
  const messages = useMessages();
  const t = messages.admin.backups.recovery.kit;
  const [coverage, setCoverage] = useState<"current" | "stale" | "unknown" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void fetch(endpoint, { cache: "no-store" }).then(async (response) => {
      const covered = response.ok ? (await response.json()).data.covered : null;
      setCoverage(covered === true ? "current" : covered === false ? "stale" : "unknown");
    }).catch(() => setCoverage("unknown"));
  }, []);

  async function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = fields.get("password");
    if (password !== fields.get("confirm")) return setError(t.mismatch);
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ password, code: fields.get("code") }),
      });
      const { data, error } = await response.json();
      if (!response.ok) {
        const code = refusalCode(error?.code, error?.details?.[0]?.reason);
        return setError(code === CSRF_STALE_CODE ? messages.errors.csrfStale : t.failed);
      }
      if (!data.armored?.startsWith("-----BEGIN AGE ENCRYPTED FILE-----")) return setError(t.failed);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([data.armored], { type: "application/octet-stream" }));
      link.download = "hosting-panel-recovery.json.age";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      setError(t.failed);
    } finally {
      form.reset();
      setBusy(false);
    }
  }

  return (
    <form className="space-y-3 pb-5" onSubmit={download} method="post">
      <h3 className="text-body font-semibold">{t.title}</h3>
      <p className="text-body">{t.help}</p>
      {coverage && <Alert role="status" variant={coverage === "current" ? "ok" : "warning"}>
        <AlertDescription>{t[coverage]}</AlertDescription>
      </Alert>}
      <fieldset disabled={busy} className="space-y-3">
        <Label htmlFor="kit-password">{t.password}</Label>
        <Input id="kit-password" name="password" type="password" autoComplete="new-password" minLength={16} maxLength={128} required />
        <Label htmlFor="kit-confirm">{t.confirm}</Label>
        <Input id="kit-confirm" name="confirm" type="password" autoComplete="new-password" required />
        <Label htmlFor="kit-code">{t.code}</Label>
        <Input id="kit-code" name="code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" required />
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <Button type="submit">{busy ? t.busy : t.download}</Button>
      </fieldset>
    </form>
  );
}
