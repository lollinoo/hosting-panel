"use client";

import type { DeletedAppStackBackupDto } from "@hosting-panel/contracts";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useVisitPath } from "@/components/customer/visit-path";
import { useTimeText } from "@/components/shared/local-time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CatalogSection } from "@/components/ui/catalog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { useLocale, useMessages } from "@/i18n/provider";
import { formatSize } from "@/lib/file-browser";
import { postAppCreation, unknownCreationText } from "./app-stack-install";
import { appStackRefusalText } from "./app-stack-view";

type Props = { orgId: string; csrfToken: string; copies: DeletedAppStackBackupDto[] };

/** Choose a retained copy for a private installation. Restoring its data is a separate confirmation. */
export function AppRecoveryForm({ orgId, csrfToken, copies }: Props) {
  const m = useMessages();
  const t = m.apps.recovery;
  const locale = useLocale();
  const when = useTimeText(locale);
  const visitPath = useVisitPath();
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [backupId, setBackupId] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<DeletedAppStackBackupDto | null>(null);
  const source = pending ?? copies.find((copy) => copy.id === backupId);
  const locked = busy || pending !== null;

  async function install(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !source || !name.trim()) return;
    setBusy(true);
    setError(null);
    const url = `${visitPath}/api/bff/orgs/${orgId}/app-stacks/deleted-backups/${source.id}/install`;
    const body = { name: name.trim(), templateVersionId: source.templateVersionId };
    const result = await postAppCreation(keys.current, csrfToken, url, body, pending !== null);
    const stackId = result.data?.data?.stackId;
    if (result.ok && typeof stackId === "string") {
      router.push(`${visitPath}/apps/${encodeURIComponent(stackId)}/data`);
      return;
    }
    setBusy(false);
    if (!result.known) {
      setPending(source);
      setError(unknownCreationText(m, result));
      return;
    }
    setPending(null);
    const code = result.data?.error?.code ?? "";
    const reason = result.data?.error?.details?.[0]?.reason;
    const message = appStackRefusalText(m, code, reason);
    const unavailable = result.status === 404 || reason === "version_mismatch" || reason === "STACK_TEMPLATE_UNPUBLISHED" || (result.status === 409 && message === m.errors.generic);
    setError(unavailable ? t.unavailable : message);
  }

  return (
    <CatalogSection title={t.title} description={t.steps}>
      <form className="max-w-3xl space-y-4 px-5 py-4" onSubmit={install}>
        <div className="space-y-1.5">
          <Label htmlFor="app-recovery-copy">{t.backup}</Label>
          <NativeSelect id="app-recovery-copy" required disabled={locked} value={backupId} onChange={(e) => setBackupId(e.target.value)}>
            <option value="">{t.choose}</option>
            {copies.map((copy) => (
              <option key={copy.id} value={copy.id}>
                {copy.stackName} · {when(copy.startedAt)}{copy.sizeBytes === null ? "" : ` · ${formatSize(copy.sizeBytes, locale)}`}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="app-recovery-name">{t.name}</Label>
          <Input id="app-recovery-name" required readOnly={locked} maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button type="submit" disabled={busy || !source || !name.trim()}>
          {busy ? m.apps.wizard.installing : pending ? m.apps.wizard.retry : t.install}
        </Button>
      </form>
    </CatalogSection>
  );
}
