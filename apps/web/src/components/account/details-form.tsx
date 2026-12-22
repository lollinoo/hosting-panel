"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { AdminUserDto } from "@hosting-panel/contracts";
import { Button } from "@/components/ui/button";
import { Drawer } from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { errorMessage, format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";

type Details = {
  csrfToken: string;
  name: string;
  isAdmin: boolean;
  user?: AdminUserDto;
  orgId?: string;
};

export function DetailsForm({ csrfToken, name, isAdmin, user, orgId }: Details) {
  const m = useMessages();
  const t = m.account.details;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const max = isAdmin && !orgId ? 200 : 120;
  const label = orgId ? (isAdmin ? m.admin.users.details.orgName : t.company) : t.name;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = String(form.get("name") ?? "").trim();
    setSaved(false);
    if (!value) return setError(format(t.invalidName, { max }));
    const path = orgId
      ? `${isAdmin ? "/api/admin/organizations" : "/api/bff/orgs"}/${encodeURIComponent(orgId)}/name`
      : user ? `/api/admin/users/${encodeURIComponent(user.id)}/profile` : "/api/account/profile";
    setBusy(true);
    setError("");
    try {
      const res = await fetch(path, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ name: value, ...(user ? { locale: form.get("locale") } : {}) }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const code = refusalCode(data?.error?.code, data?.error?.details?.[0]?.reason);
        return setError(code === "VALIDATION_ERROR" ? format(t.invalidName, { max }) : errorMessage(m, code));
      }
      setSaved(true);
      router.refresh();
    } catch {
      setError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={submit} onChange={() => { setSaved(false); setError(""); }}>
      <div className="space-y-1.5">
        <Label htmlFor="details-name">{label}</Label>
        <Input id="details-name" name="name" defaultValue={name} maxLength={max} autoComplete="off" disabled={busy} required />
      </div>
      {user && (
        <div className="space-y-1.5">
          <Label htmlFor="details-language">{m.account.languageLabel}</Label>
          <NativeSelect id="details-language" name="locale" defaultValue={user.locale} disabled={busy} required>
            <option value="it" lang="it">{m.common.italian}</option>
            <option value="en" lang="en">{m.common.english}</option>
          </NativeSelect>
        </div>
      )}
      {error && <p role="alert" className="text-caption text-down">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {saved && <p role="status" className="text-body text-ok">{t.saved}</p>}
        <Button type="submit" disabled={busy}>{m.common.save}</Button>
      </div>
    </form>
  );
}

export function RenameDrawer({ onClose, ...props }: Omit<Details, "user"> & { orgId: string; onClose: () => void }) {
  const m = useMessages();
  const t = m.account.details;
  return (
    <Drawer open onOpenChange={(open) => !open && onClose()} title={props.isAdmin ? m.admin.users.details.rename : t.rename} description={t.renameHint}>
      <DetailsForm {...props} />
    </Drawer>
  );
}
