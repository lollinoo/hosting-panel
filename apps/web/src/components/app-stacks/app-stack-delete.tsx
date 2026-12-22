"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AppStackAllowedAction, AppStackStatus } from "@hosting-panel/contracts";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appStackRefusalText } from "./app-stack-view";

export function canConfirmDelete(typed: string, name: string, busy: boolean): boolean {
  return typed === name && !busy;
}

export function AppStackDelete({
  orgId,
  stackId,
  csrfToken,
  stackName,
  hasData,
  status,
  actions,
}: {
  orgId: string;
  stackId: string;
  csrfToken: string;
  stackName: string;
  hasData: boolean;
  /** The status shown, for the wording of a refusal. */
  status?: AppStackStatus;
  /** The detail's `allowedActions`: the button follows them, not the status. */
  actions?: readonly AppStackAllowedAction[];
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const t = m.apps.delete;
  const router = useRouter();
  const keys = useRef<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [destroyData, setDestroyData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [before, after] = t.body.split("{name}");

  function show() {
    setTyped("");
    setDestroyData(false);
    setError(null);
    setOpen(true);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfirmDelete(typed, stackName, busy)) return;
    setBusy(true);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, "delete", "DELETE", `${visitPath}/api/bff/orgs/${orgId}/app-stacks/${stackId}`, {
      confirmName: typed,
      destroyData,
    });
    if (sent.ok) {
      router.push(visitPath + "/apps");
      router.refresh();
      return;
    }
    setBusy(false);
    setError(appStackRefusalText(m, sent.code, sent.reason, status));
  }

  return (
    <>
      <Button type="button" variant="destructive" disabled={!actions?.includes("stack.delete")} onClick={show}>
        <ACTION_ICON.delete aria-hidden />
        {t.open}
      </Button>
      <Dialog open={open} onOpenChange={(o) => !o && !busy && setOpen(false)}>
        <DialogContent>
          <form onSubmit={submit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t.title}</DialogTitle>
              <DialogDescription>
                {before}
                <strong>{stackName}</strong>
                {after}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="app-delete-name">{format(t.typeName, { name: stackName })}</Label>
              <Input id="app-delete-name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" readOnly={busy} />
            </div>
            {hasData && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <input
                    id="app-delete-data"
                    type="checkbox"
                    checked={destroyData}
                    onChange={(e) => setDestroyData(e.target.checked)}
                    aria-describedby="app-delete-data-note"
                    disabled={busy}
                  />
                  <Label htmlFor="app-delete-data">{t.destroyData}</Label>
                </div>
                <p id="app-delete-data-note" className="text-body text-muted">
                  {t.keepNote}
                </p>
                {destroyData && (
                  <>
                    <p role="status" className="flex items-center gap-2 text-body font-medium text-down">
                      <AlertTriangle aria-hidden className="h-4 w-4 shrink-0" />
                      {t.destroyWarning}
                    </p>
                    {/* The backups of a deleted application stay until the retention period is over (ADR-0038 K7). */}
                    <p className="text-body text-muted">{t.destroyBackupsNote}</p>
                  </>
                )}
              </div>
            )}
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
                {m.apps.actions.cancel}
              </Button>
              <Button type="submit" variant="destructive" disabled={!canConfirmDelete(typed, stackName, busy)}>
                {busy ? t.deleting : destroyData ? t.confirmWithData : t.confirm}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
