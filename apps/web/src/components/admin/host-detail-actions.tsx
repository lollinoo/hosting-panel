"use client";

import * as React from "react";
import type { OperationStatus, RuntimeBackend } from "@hosting-panel/contracts";
import { OperationTimeline } from "@/components/shared/operation-timeline";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/badge";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Panel } from "@/components/ui/panel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage, format, type Messages } from "@/i18n";
import { CSRF_STALE_CODE, refusalCode } from "@/lib/csrf-stale";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { useMessages } from "@/i18n/provider";
import { AlertTriangle, Loader2, type LucideIcon } from "lucide-react";

const Run = ACTION_ICON.start;
const Probe = ACTION_ICON.test;

export interface HostDetailActionsProps {
  hostId: string;
  csrfToken?: string;
  /** null = the backend is unknown because its reads failed: no backend is named. */
  runtimeBackend?: RuntimeBackend | null;
}

const MAINTENANCE_ACTIONS = [
  { action: "collect_diagnostics", text: "collectDiagnostics" },
  { action: "verify_storage_posture", text: "verifyStorage" },
  { action: "refresh_host_inventory", text: "refreshInventory" },
] as const;

/** `asks`: the policy closes every incoming port but the base ones, so it is sent only after the Firewall page's dialog (#387). */
const SECURITY_POLICIES = [
  { policyRef: "verify_baseline_firewall", text: "verifyFirewall", asks: false },
  { policyRef: "apply_dedicated_nftables_22_80_443", text: "applyFirewall", asks: true },
] as const;

type RefusedAnswer = { code?: string; message?: string; details?: { reason?: string }[] } | undefined;

/** The answer's own message, which names the policy that refused; a stale token only needs a page reload, whatever the guard's sentence says. */
function refusalMessage(m: Messages, error: RefusedAnswer, fallback: string): string {
  if (refusalCode(error?.code, error?.details?.[0]?.reason) === CSRF_STALE_CODE) return errorMessage(m, CSRF_STALE_CODE);
  return error?.message || fallback;
}

/** One action in a panel's list: what it is and does on the left, its button on the right. */
function ActionRow({ label, code, description, children }: { label?: string; code?: string; description: string; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3.5">
      <div className="min-w-0 max-w-[68ch]">
        {label ? <div className="text-body font-medium text-foreground">{label}</div> : null}
        {code ? <div className="font-mono text-caption text-muted">{code}</div> : null}
        <p className="text-caption text-muted">{description}</p>
      </div>
      {children}
    </li>
  );
}

export function HostDetailActions({
  hostId,
  csrfToken,
  runtimeBackend = "disabled",
}: HostDetailActionsProps) {
  const m = useMessages();
  const t = m.admin.actions;
  const [loadingMode, setLoadingMode] = React.useState(false);
  // One key per action, kept after a 5xx or a lost reply so a retry replays; an answer of 2xx or 4xx ends it.
  const keys = React.useRef<KeptKeys>({});
  const [loadingActionKey, setLoadingActionKey] = React.useState<string | null>(null);

  const [modeResult, setModeResult] = React.useState<{
    success: boolean;
    code?: string;
    message?: string;
  } | null>(null);

  const [actionFeedback, setActionFeedback] = React.useState<{
    variant: "idle" | "warn" | "down";
    code: string;
    message: string;
  } | null>(null);

  const [activeOperation, setActiveOperation] = React.useState<{
    operationId: string;
    status: OperationStatus;
    title: string;
  } | null>(null);

  /** The policy that waits for the administrator's confirmation: nothing is sent until then. */
  const [asking, setAsking] = React.useState<{ policyRef: string; label: string } | null>(null);

  const testSharedModeGating = async () => {
    if (!csrfToken) return;
    setLoadingMode(true);
    setModeResult(null);

    try {
      const res = await fetch(`/api/bff/hosts/${hostId}/mode`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          hostingMode: "shared",
          reason: t.modeReason,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setModeResult({
          success: false,
          code: data.error?.code || "ERROR",
          message: refusalMessage(m, data.error, t.modeRejected),
        });
      } else {
        setModeResult({
          success: true,
          message: t.modeUnexpected,
        });
      }
    } catch {
      setModeResult({
        success: false,
        code: "NETWORK_ERROR",
        message: t.networkError,
      });
    } finally {
      setLoadingMode(false);
    }
  };

  const triggerHostMaintenance = async (action: string, label: string) => {
    if (!csrfToken) return;
    setLoadingActionKey(`maint:${action}`);
    setActionFeedback(null);

    try {
      const sentBody = JSON.stringify({
        action,
        reason: format(t.maintReason, { action }),
      });
      const res = await fetch(`/api/bff/hosts/${hostId}/maintenance`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, `maint:${action}`, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, `maint:${action}`, res.status);

      const payload = (await res.json()) as {
        data?: { operationId?: string; status?: OperationStatus };
        error?: RefusedAnswer;
      };

      if (res.status === 202 && payload.data?.operationId) {
        setActiveOperation({
          operationId: payload.data.operationId,
          status: payload.data.status ?? "queued",
          title: format(t.maintTitle, { label, action }),
        });
      } else if (!res.ok) {
        const code = payload.error?.code || "ERROR";
        setActionFeedback({
          variant:
            code === "HOST_POLICY_DENIED"
              ? "warn"
              : code === "NOT_SUPPORTED"
                ? "idle"
                : "down",
          code,
          message: refusalMessage(m, payload.error, t.maintRejected),
        });
      }
    } catch {
      setActionFeedback({
        variant: "down",
        code: "NETWORK_ERROR",
        message: t.networkError,
      });
    } finally {
      setLoadingActionKey(null);
    }
  };

  const triggerHostSecurity = async (policyRef: string, label: string) => {
    if (!csrfToken) return;
    setLoadingActionKey(`sec:${policyRef}`);
    setActionFeedback(null);

    try {
      const sentBody = JSON.stringify({
        policyRef,
        reason: format(t.secReason, { policy: policyRef }),
      });
      const res = await fetch(`/api/bff/hosts/${hostId}/security`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, `sec:${policyRef}`, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, `sec:${policyRef}`, res.status);

      const payload = (await res.json()) as {
        data?: { operationId?: string; status?: OperationStatus };
        error?: RefusedAnswer;
      };

      if (res.status === 202 && payload.data?.operationId) {
        setActiveOperation({
          operationId: payload.data.operationId,
          status: payload.data.status ?? "queued",
          title: format(t.secTitle, { label, policy: policyRef }),
        });
      } else if (!res.ok) {
        const code = payload.error?.code || "ERROR";
        setActionFeedback({
          variant: code === "NOT_SUPPORTED" ? "idle" : "down",
          code,
          message: refusalMessage(m, payload.error, t.secRejected),
        });
      }
    } catch {
      setActionFeedback({
        variant: "down",
        code: "NETWORK_ERROR",
        message: t.networkError,
      });
    } finally {
      setLoadingActionKey(null);
    }
  };

  const isAnyActionBusy = loadingActionKey !== null;

  /** A button that starts one action: the verb's icon, or the spinner while that action is on its way. */
  const icon = (busy: boolean, Icon: LucideIcon) => (busy ? <Loader2 aria-hidden className="animate-spin" /> : <Icon aria-hidden />);

  return (
    <div className="space-y-6">
      {/* Live 202 Accepted Operation Timeline for Host Operations */}
      {activeOperation && (
        <OperationTimeline
          pollUrl={`/api/bff/hosts/${hostId}/operations/${activeOperation.operationId}`}
          operationId={activeOperation.operationId}
          initialStatus={activeOperation.status}
          title={activeOperation.title}
          onDismiss={() => setActiveOperation(null)}
        />
      )}

      {/* Action Error / Policy Rejection Feedback */}
      {actionFeedback && (
        <Alert variant={actionFeedback.variant}>
          <AlertTriangle aria-hidden className="h-4 w-4" />
          <AlertTitle className="font-mono text-caption">
            {format(t.outcome, { code: actionFeedback.code })}
          </AlertTitle>
          <AlertDescription>{actionFeedback.message}</AlertDescription>
        </Alert>
      )}

      {/* 1. Shared Mode Gating (AC-F1-06 & AC-F2-10) */}
      <Panel title={t.gatingTitle} description={t.gatingHint}>
        <div className="space-y-3 px-5 py-4">
          <Button variant="outline" onClick={testSharedModeGating} disabled={loadingMode}>
            {icon(loadingMode, Probe)}
            {t.gatingButton}
          </Button>

          {modeResult && (
            <Alert variant={modeResult.code === "SHARED_MODE_GATED" ? "warn" : "down"}>
              <AlertTriangle aria-hidden className="h-4 w-4" />
              <AlertTitle className="font-mono text-caption">
                {format(t.policyResponse, { code: modeResult.code ?? "" })}
              </AlertTitle>
              <AlertDescription>{modeResult.message}</AlertDescription>
            </Alert>
          )}
        </div>
      </Panel>

      {/* 2. Allowlisted Host Maintenance Triggers (AC-F2-04 & AC-F2-06) */}
      <Panel
        title={t.maintSectionTitle}
        description={t.maintSectionHint}
        actions={
          runtimeBackend !== null ? (
            <Tag className="font-mono">{format(m.admin.host.backend, { backend: runtimeBackend })}</Tag>
          ) : undefined
        }
      >
        <ul className="divide-y">
          {MAINTENANCE_ACTIONS.map((item) => {
            const text = t[item.text];
            return (
              <ActionRow key={item.action} label={text.label} code={item.action} description={text.description}>
                <Button
                  variant="outline"
                  disabled={isAnyActionBusy}
                  onClick={() => triggerHostMaintenance(item.action, text.label)}
                >
                  {icon(loadingActionKey === `maint:${item.action}`, Run)}
                  {t.run}
                </Button>
              </ActionRow>
            );
          })}
          {/* Policy Rejection Verification Button */}
          <ActionRow description={t.forbiddenTest}>
            <Button
              variant="outline"
              disabled={isAnyActionBusy}
              onClick={() => triggerHostMaintenance("kernel_patch_drain", t.forbiddenLabel)}
            >
              {icon(loadingActionKey === "maint:kernel_patch_drain", Probe)}
              {t.forbiddenButton}
            </Button>
          </ActionRow>
        </ul>
      </Panel>

      {/* 3. Allowlisted Host Security / nftables Triggers */}
      <Panel title={t.secSectionTitle} description={t.secSectionHint}>
        <ul className="divide-y">
          {SECURITY_POLICIES.map((sec) => {
            const text = t[sec.text];
            return (
              <ActionRow key={sec.policyRef} label={text.label} code={sec.policyRef} description={text.description}>
                <Button
                  variant="outline"
                  disabled={isAnyActionBusy}
                  onClick={() => (sec.asks ? setAsking({ policyRef: sec.policyRef, label: text.label }) : triggerHostSecurity(sec.policyRef, text.label))}
                >
                  {icon(loadingActionKey === `sec:${sec.policyRef}`, Run)}
                  {t.runPolicy}
                </Button>
              </ActionRow>
            );
          })}
        </ul>
      </Panel>

      {/* The Firewall page's own dialog: SSH on another port is lost when the base rules load (ADR 0028 limit 25). */}
      {asking && (
        <Dialog open onOpenChange={(open) => !open && setAsking(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{m.admin.firewall.base.applyTitle}</DialogTitle>
              <DialogDescription>{m.admin.firewall.base.applyBodyFromServer}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAsking(null)}>
                {m.common.cancel}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setAsking(null);
                  return triggerHostSecurity(asking.policyRef, asking.label);
                }}
              >
                {m.admin.firewall.base.applyConfirm}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
