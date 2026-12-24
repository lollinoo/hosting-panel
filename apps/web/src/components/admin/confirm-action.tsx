"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { guardDialogClose } from "@/components/customer/file-dialogs";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { useMessages } from "@/i18n/provider";
import { firewallErrorText } from "@/lib/admin-firewall";
import { followRestart } from "@/lib/admin-restart";
import { updatesErrorText } from "@/lib/admin-updates";
import { keyedSend } from "@/lib/keyed-send";
import { cn } from "@/lib/utils";

type Phase = "running" | "succeeded" | "failed" | "unknown" | "signedOut";

/** What sends the action and follows it; the look of the control that starts it is the caller's. */
// A type alias, not an interface: a test hands the props to a function that takes a Record, which an interface does not fit.
export type ConfirmActionOptions = {
  csrfToken: string; name: string; url: string; method?: "POST" | "DELETE"; body?: Record<string, unknown>;
  /** Only "destructive" is read here: it makes the dialog's confirm button destructive. */
  variant?: "default" | "outline" | "destructive";
  dialog?: { title: string; body: string; confirm: string };
  /** Which sentences explain a refusal; "firewall-base" is the apply button, whose NOT_FOUND is the host row. */
  errors: "firewall" | "firewall-base" | "updates";
  follow?: { ms: number; reload?: boolean; running: string; done: string; failed: string; unknown: string };
  runningOperationId?: string | null;
};

export type ConfirmActionProps = ConfirmActionOptions & {
  label: string; busyLabel?: string; ariaLabel?: string; disabled?: boolean;
  /** The button's size: "sm" (the default) is for a table; a panel's header action takes "default", like every other button. */
  size?: "default" | "sm";
  /** An action icon (`ACTION_ICON.*`) before the label. */
  icon?: React.ReactNode;
  /** The wrapper's own classes, on top of `space-y-1`: where the button and its progress line sit among their siblings. */
  className?: string;
};

/**
 * The logic of `ConfirmAction` without its button, so a menu item of a table row (`RowActionsItem`) can start the same
 * action. `start` opens the dialog, or sends at once when there is none; `busy` is true while it sends or while the operation
 * it started is followed; `dialog` is the controlled confirmation (put it after the menu, outside it); `status` is the
 * progress and error line (put it in the row's state cell).
 */
export function useConfirmAction(p: ConfirmActionOptions) {
  const m = useMessages();
  const router = useRouter();
  const keys = React.useRef<Record<string, string>>({});
  const busyRef = React.useRef(false);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [phase, setPhase] = React.useState<Phase | null>(p.runningOperationId && p.follow ? "running" : null);
  const { follow, runningOperationId } = p;
  const errorText = (code: string, reason?: string) =>
    p.errors === "updates" ? updatesErrorText(m, code, reason) : firewallErrorText(m, code, reason, p.errors === "firewall-base");

  async function track(operationId: string) {
    if (!follow) return;
    setPhase("running");
    const end = await followRestart(operationId, undefined, follow.ms);
    setPhase(end);
    // Only a known end reloads; an unknown or signed-out end keeps its sentence on screen.
    if (follow.reload && (end === "succeeded" || end === "failed")) window.location.reload();
    else router.refresh();
  }

  React.useEffect(() => {
    if (runningOperationId) void track(runningOperationId);
    // Resume once per running operation, not on every render.
  }, [runningOperationId]);

  async function send() {
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const sent = await keyedSend(keys.current, p.csrfToken, p.name, p.method ?? "POST", p.url, p.body ?? {});
    busyRef.current = false;
    setBusy(false);
    if (!sent.ok) {
      setError(errorText(sent.code, sent.reason));
      return;
    }
    setOpen(false);
    const operationId = (sent.data as { data?: { operationId?: string | null } } | null)?.data?.operationId;
    if (follow && operationId) void track(operationId);
    else router.refresh();
  }

  const status = phase === "running" ? follow?.running
    : phase === "succeeded" ? follow?.done
    : phase === "failed" ? follow?.failed
    : phase === "unknown" ? follow?.unknown
    : phase === "signedOut" ? errorText("UNAUTHENTICATED")
    : null;

  function start() {
    setError(null);
    if (p.dialog) setOpen(true);
    else void send();
  }

  const dialog = p.dialog ? (
    <Dialog open={open} onOpenChange={guardDialogClose(() => busyRef.current, setOpen)}>
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        <DialogHeader>
          <DialogTitle>{p.dialog.title}</DialogTitle>
          <DialogDescription>{p.dialog.body}</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>{m.common.cancel}</Button>
          <Button type="button" variant={p.variant === "destructive" ? "destructive" : "default"} disabled={busy} onClick={() => void send()}>
            {p.dialog.confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;

  const statusLine = (
    <>
      {error && !open && <p role="alert" className="text-caption text-destructive">{error}</p>}
      <p role="status" className="text-caption text-muted-foreground">{status}</p>
    </>
  );

  return { start, busy: busy || phase === "running", dialog, status: statusLine };
}

/** A button that sends one admin action, optionally after a dialog, and follows the operation it starts to its end. */
export function ConfirmAction(p: ConfirmActionProps) {
  const { start, busy, dialog, status } = useConfirmAction(p);
  return (
    <div className={cn("space-y-1", p.className)}>
      <Button type="button" size={p.size ?? "sm"} variant={p.variant ?? "outline"} disabled={p.disabled || busy} aria-label={p.ariaLabel} onClick={start}>
        {p.icon}
        {busy && p.busyLabel ? p.busyLabel : p.label}
      </Button>
      {dialog}
      {status}
    </div>
  );
}
