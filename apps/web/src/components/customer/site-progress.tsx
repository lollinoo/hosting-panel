"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { isTerminalOperationStatus, type OperationDto } from "@hosting-panel/contracts";
import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Panel } from "@/components/ui/panel";
import type { Messages } from "@/i18n";
import { refusalCode } from "@/lib/csrf-stale";
import { followOperation } from "@/lib/follow-operation";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { siteChangeErrorMessage } from "@/lib/site-delete";
import { useMessages } from "@/i18n/provider";

type Progress = Pick<OperationDto, "id" | "status" | "steps"> & { readonly errorCode?: OperationDto["errorCode"] };

/** Follows the latest setup of a site. The operation id comes from the server, so a reload resumes it. */
export function SiteProgress({
  orgId,
  siteId,
  csrfToken,
  initial,
  steps,
}: {
  orgId: string;
  siteId: string;
  csrfToken: string;
  initial: Progress | null;
  steps: readonly (keyof Messages["site"]["progress"])[];
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const router = useRouter();
  const [op, setOp] = useState<Progress | null>(initial);
  // What the card says about reading the setup: nothing, that it keeps trying, or that it has stopped (issue #329).
  const [pollNote, setPollNote] = useState<"retrying" | "signedOut" | "stopped" | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opId = op?.id;
  const done = op ? isTerminalOperationStatus(op.status) : false;
  const failed = op?.status === "failed" || op?.status === "cancelled";
  // The executor's answer was lost: the worker parked the setup `unknown` and its running step with it. It is being
  // checked, neither stopped nor not started, and the card goes on following it (issue #449).
  const unsettled = !done && (op?.status === "unknown" || (op?.steps.some((x) => x.status === "unknown") ?? false));
  const refreshed = useRef(false);
  const keys = useRef<KeptKeys>({});

  useEffect(() => {
    if (!opId || done) return;
    setPollNote(null);
    return followOperation({
      url: `${visitPath}/api/bff/orgs/${orgId}/operations/${opId}`,
      intervalMs: 2000,
      immediate: false,
      onOperation: (next) => {
        setOp(next);
        setPollNote(null);
      },
      onTrouble: () => setPollNote("retrying"),
      // A refused read is refused again: it stops, and the card says why instead of saying it keeps trying.
      onRefused: (status) => setPollNote(status === 401 ? "signedOut" : "stopped"),
    });
  }, [orgId, opId, done]);

  // Once the setup succeeded the page re-renders as a normal site.
  useEffect(() => {
    if (op?.status === "succeeded" && !refreshed.current) {
      refreshed.current = true;
      router.refresh();
    }
  }, [op?.status, router]);

  async function retry() {
    setRetrying(true);
    setError(null);
    try {
      // The key is kept after a 5xx or a lost reply, so a second click replays the first instead of repeating it.
      const payload = JSON.stringify({ action: "retry" });
      const res = await fetch(`${visitPath}/api/bff/orgs/${orgId}/managed-sites/${siteId}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken, "Idempotency-Key": keyFor(keys.current, "retry", payload) },
        body: payload,
      });
      settleKey(keys.current, "retry", res.status);
      const body = await res.json().catch(() => null);
      if (res.status === 202 && body?.data?.operationId) {
        setOp({ id: body.data.operationId, status: "accepted", steps: [] });
      } else {
        const reason: string | undefined = body?.error?.details?.[0]?.reason;
        setError(siteChangeErrorMessage(m, refusalCode(body?.error?.code, reason), reason));
      }
    } catch {
      setError(m.errors.generic);
    } finally {
      setRetrying(false);
    }
  }

  const stepStatus = (key: string) => op?.steps.find((s) => s.key === key)?.status;

  return (
    <Panel title={m.site.progress.title}>
      <div className="space-y-4 px-5 py-4">
        <ol className="space-y-2 text-body" aria-live="polite">
          {steps.map((key) => {
            const s = stepStatus(key);
            const running = s === "running" || (s === "unknown" && unsettled);
            const Icon = s === "succeeded" ? CheckCircle2 : s === "failed" ? XCircle : running ? Loader2 : Circle;
            return (
              <li key={key} className="flex items-center gap-2" aria-current={running ? "step" : undefined}>
                <Icon
                  aria-hidden
                  className={`h-4 w-4 ${running ? "animate-spin" : ""} ${s === "failed" ? "text-down" : s === "succeeded" ? "text-ok" : "text-muted-2"}`}
                />
                <span className={s ? "" : "text-muted"}>{m.site.progress[key]}</span>
              </li>
            );
          })}
        </ol>
        {/* Not once the card has stopped reading: its note then says to reload, and "the page updates by itself" would be false. */}
        {unsettled && pollNote !== "stopped" && pollNote !== "signedOut" && (
          <p role="status" className="text-body">
            {m.site.progress.checking}
          </p>
        )}
        {pollNote && !done && (
          <p role="status" className="text-caption text-muted">
            {pollNote === "retrying" ? m.site.progress.pollError : pollNote === "signedOut" ? m.errors.UNAUTHENTICATED : m.site.progress.pollStopped}
          </p>
        )}
        {failed && (
          <Alert variant="destructive" role="alert">
            <AlertDescription className="space-y-3">
              {/* Closed without knowing how it ended (the panel gave up reading it, or an administrator closed it by hand): the site may be fine or half built, so the card asks to look first (issue #201). */}
              <p>{op?.errorCode === "OPERATION_AMBIGUOUS" ? m.site.progress.unconfirmed : m.site.progress.failed}</p>
              {error && <p>{error}</p>}
              <Button type="button" onClick={retry} disabled={retrying}>
                <ACTION_ICON.retry aria-hidden />
                {retrying ? m.site.progress.retrying : m.site.progress.retry}
              </Button>
            </AlertDescription>
          </Alert>
        )}
      </div>
    </Panel>
  );
}
