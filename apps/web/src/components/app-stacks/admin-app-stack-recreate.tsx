"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AppStackStatus } from "@hosting-panel/contracts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { keyedSend } from "@/lib/keyed-send";
import { appStackRefusalText } from "./app-stack-view";

export function canConfirmRecreate(typed: string, componentKey: string, busy: boolean): boolean {
  return typed === componentKey && !busy;
}

/** The refusals only this action has, then the application's own sentences. */
function recreateRefusalText(m: Messages, sent: { code: string; reason?: string }, status: AppStackStatus): string {
  const t = m.admin.appStack.recreate.refusal;
  if (sent.reason === "component_strict") return t.strict;
  if (sent.reason === "stopped") return t.stopped;
  if (sent.reason === "confirmation_mismatch") return t.mismatch;
  return appStackRefusalText(m, sent.code, sent.reason, status);
}

/**
 * The server administrator's one action on a customer's application (ADR-0041): create the container of one component
 * again, to free the files it wrote outside its data folders. The administrator types the component's key; the answer
 * only says the operation was accepted, and the page then shows the application as updating.
 */
export function AdminAppStackRecreate({
  stackId,
  componentKey,
  csrfToken,
  status,
  open,
  onClose,
  onStarted,
  keys: parentKeys,
}: {
  stackId: string;
  componentKey: string;
  csrfToken: string;
  /** The status the page shows: the refusals follow the API's own table. */
  status: AppStackStatus;
  open: boolean;
  onClose: () => void;
  /** The operation was accepted. */
  onStarted: () => void;
  /** The parent's kept keys: closing the dialog does not lose the key of a send that got no answer. */
  keys?: React.MutableRefObject<Record<string, string>>;
}) {
  const m = useMessages();
  const t = m.admin.appStack.recreate;
  const router = useRouter();
  const ownKeys = useRef<Record<string, string>>({});
  const keys = parentKeys ?? ownKeys;
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `recreate-key-${componentKey}`;

  useEffect(() => {
    if (open) {
      setTyped("");
      setError(null);
    }
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfirmRecreate(typed, componentKey, busy)) return;
    setBusy(true);
    setError(null);
    const sent = await keyedSend(keys.current, csrfToken, `recreate:${componentKey}`, "POST", `/api/admin/app-stacks/${stackId}/components/${componentKey}/recreate`, {
      confirmComponentKey: typed,
    });
    setBusy(false);
    if (sent.ok) {
      onClose();
      onStarted();
      router.refresh();
      return;
    }
    setError(recreateRefusalText(m, sent, status));
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()}>
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <form onSubmit={submit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{format(t.title, { component: componentKey })}</DialogTitle>
              <DialogDescription>{t.lostFiles}</DialogDescription>
            </DialogHeader>
            <ul className="list-disc space-y-1 pl-5 text-body text-muted-foreground">
              <li>{t.dependants}</li>
              <li>{t.onlyThis}</li>
              <li>{t.noDownload}</li>
              <li>{t.customerSees}</li>
            </ul>
            <div className="space-y-1.5">
              <Label htmlFor={inputId}>{format(t.typeKey, { component: componentKey })}</Label>
              <Input id={inputId} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" readOnly={busy} />
            </div>
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t.cancel}
              </Button>
              <Button type="submit" variant="destructive" disabled={!canConfirmRecreate(typed, componentKey, busy)}>
                {busy ? t.working : t.confirm}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
