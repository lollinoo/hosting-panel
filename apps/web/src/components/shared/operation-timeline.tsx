"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  isTerminalOperationStatus,
  type OperationDto,
  type OperationStatus,
  type OperationStepStatus,
} from "@hosting-panel/contracts";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { followOperation, OPERATION_FOLLOW_LIMIT_MS } from "@/lib/follow-operation";
import { Badge, Tag } from "@/components/ui/badge";
import type { Tone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Panel } from "@/components/ui/panel";
import { LoadingState } from "@/components/ui/states";
import { cn } from "@/lib/utils";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { CheckCircle2, XCircle, Loader2, Clock, AlertTriangle } from "lucide-react";

export interface OperationTimelineProps {
  pollUrl: string;
  operationId: string;
  initialStatus?: OperationStatus;
  title?: string;
  onDismiss?: () => void;
}

/** The tone of an operation as a whole. */
export function operationTone(status: OperationStatus): Tone {
  switch (status) {
    case "succeeded":
      return "ok";
    case "failed":
      return "down";
    case "unknown":
      return "warn";
    case "queued":
    case "processing":
    case "accepted":
    case "reconciling":
      return "busy";
    case "cancelled":
      return "idle";
  }
}

/** The tone of one step of an operation. */
export function stepTone(status: OperationStepStatus): Tone {
  switch (status) {
    case "succeeded":
      return "ok";
    case "failed":
      return "down";
    case "unknown":
      return "warn";
    case "running":
      return "busy";
    case "pending":
    case "cancelled":
    case "skipped":
      return "idle";
  }
}

/** The text colour of each tone: a step's icon wears the colour of the pill beside it. */
const ICON_TEXT: Readonly<Record<Tone, string>> = {
  ok: "text-ok",
  warn: "text-warn",
  down: "text-down",
  idle: "text-idle",
  busy: "text-busy",
};

/** The icon of one step: its shape says what happened, its colour is the tone of the step. Decoration: the pill says it in words. */
export function StepIcon({ status }: { status: OperationStepStatus }) {
  const className = `size-4 shrink-0 ${ICON_TEXT[stepTone(status)]}`;
  switch (status) {
    case "succeeded":
      return <CheckCircle2 aria-hidden="true" className={className} />;
    case "failed":
      return <XCircle aria-hidden="true" className={className} />;
    case "running":
      return <Loader2 aria-hidden="true" className={`${className} animate-spin`} />;
    case "unknown":
      return <AlertTriangle aria-hidden="true" className={className} />;
    default:
      return <Clock aria-hidden="true" className={className} />;
  }
}

export function OperationTimeline({
  pollUrl,
  operationId,
  initialStatus = "queued",
  title,
  onDismiss,
}: OperationTimelineProps) {
  const router = useRouter();
  const m = useMessages();
  const t = m.admin.operation;
  const locale = m.common.dateLocale;
  const [operation, setOperation] = React.useState<OperationDto | null>(null);
  const [pollError, setPollError] = React.useState<string | null>(null);
  const refreshedForIdRef = React.useRef<string | null>(null);

  const signedOut = m.errors.UNAUTHENTICATED;

  React.useEffect(() => {
    setPollError(null);
    // Every text shown for a read that went wrong is the page's own, never the web server's message (issue #329).
    return followOperation({
      url: pollUrl,
      intervalMs: 1000,
      immediate: true,
      limitMs: OPERATION_FOLLOW_LIMIT_MS,
      onOperation: (nextOp) => {
        setPollError(null);
        setOperation(nextOp);
        if (isTerminalOperationStatus(nextOp.status) && refreshedForIdRef.current !== nextOp.id) {
          refreshedForIdRef.current = nextOp.id;
          router.refresh();
        }
      },
      onTrouble: (kind) => setPollError(kind === "offline" ? t.pollOffline : t.pollFailed),
      onRefused: (status) => setPollError(status === 401 ? signedOut : t.pollFailed),
      onGiveUp: () => setPollError(t.slow),
    });
  }, [pollUrl, operationId, router, t, signedOut]);

  const currentStatus: OperationStatus = operation?.status ?? initialStatus;
  const hasUnknownState =
    currentStatus === "unknown" ||
    Boolean(operation?.steps.some((step) => step.status === "unknown"));

  const hasNotice =
    hasUnknownState || operation?.status === "failed" || Boolean(pollError) || (operation !== null && operation.steps.length === 0);

  const idLine = (
    <span className="font-mono">
      {format(t.idLine, { id: operation?.id ?? operationId })}
      {operation?.resourceId ? format(t.resource, { id: operation.resourceId }) : ""}
    </span>
  );

  return (
    <Panel
      title={title || t.defaultTitle}
      description={idLine}
      actions={
        <>
          <Badge variant={operationTone(currentStatus)}>{t.status[currentStatus]}</Badge>
          {operation?.kind && <Tag className="font-mono">{operation.kind}</Tag>}
          {onDismiss && (
            <Button type="button" variant="ghost" size="icon" onClick={onDismiss} aria-label={t.dismiss} title={t.dismiss}>
              <ACTION_ICON.clear aria-hidden />
            </Button>
          )}
        </>
      }
    >
      {hasNotice ? (
        <div className="space-y-4 p-5">
          {hasUnknownState && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t.unknownTitle}</AlertTitle>
              <AlertDescription>{t.unknownBody}</AlertDescription>
            </Alert>
          )}

          {operation?.status === "failed" && (
            <Alert variant="destructive">
              <XCircle className="size-4" />
              <AlertTitle className="font-mono">{format(t.errorTitle, { code: operation.errorCode || "INTERNAL_ERROR" })}</AlertTitle>
              <AlertDescription>
                {operation.errorCode === "OPERATION_AMBIGUOUS" ? t.errorUnconfirmed : operation.errorMessage || t.errorFallback}
              </AlertDescription>
            </Alert>
          )}

          {pollError && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>{t.pollTitle}</AlertTitle>
              <AlertDescription>{pollError}</AlertDescription>
            </Alert>
          )}

          {operation && operation.steps.length === 0 ? (
            <p className="text-body text-muted">{format(t.noSteps, { status: t.status[operation.status] })}</p>
          ) : null}
        </div>
      ) : null}
      {!operation ? (
        <LoadingState label={t.loading} />
      ) : operation.steps.length > 0 ? (
        <ol className={cn("divide-y divide-border-soft", hasNotice && "border-t border-border-soft")}>
          {operation.steps.map((step) => (
            <li key={step.id} className="flex items-start justify-between gap-3 px-5 py-3 text-body">
              <div className="flex items-start gap-2.5">
                <div className="mt-0.5">
                  <StepIcon status={step.status} />
                </div>
                <div>
                  <div className="font-medium text-foreground">{step.label}</div>
                  {step.message && <p className="mt-0.5 text-caption text-muted">{step.message}</p>}
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <Badge variant={stepTone(step.status)}>{t.step[step.status]}</Badge>
                {step.completedAt && (
                  <span className="font-mono text-caption text-muted">{new Date(step.completedAt).toLocaleTimeString(locale)}</span>
                )}
              </div>
            </li>
          ))}
        </ol>
      ) : null}
    </Panel>
  );
}
