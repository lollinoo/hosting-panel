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
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import {
  CheckCircle2,
  XCircle,
  Loader2,
  Clock,
  AlertTriangle,
  X,
  Activity,
} from "lucide-react";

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
  const className = `h-4 w-4 shrink-0 ${ICON_TEXT[stepTone(status)]}`;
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
  const isTerminal = isTerminalOperationStatus(currentStatus);
  const hasUnknownState =
    currentStatus === "unknown" ||
    Boolean(operation?.steps.some((step) => step.status === "unknown"));

  return (
    <div className="rounded-lg border bg-card p-4 space-y-3 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="h-4 w-4 text-primary" />
            <span className="text-sm font-semibold">
              {title || t.defaultTitle}
            </span>
            <Badge variant={operationTone(currentStatus)}>
              {!isTerminal && <Loader2 className="h-3 w-3 animate-spin mr-1 inline" />}
              {t.status[currentStatus]}
            </Badge>
            {operation?.kind && (
              <Tag className="font-mono">
                {operation.kind}
              </Tag>
            )}
          </div>
          <p className="text-[11px] font-mono text-muted-foreground">
            {format(t.idLine, { id: operation?.id ?? operationId })}
            {operation?.resourceId ? format(t.resource, { id: operation.resourceId }) : ""}
          </p>
        </div>

        {onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={onDismiss}
            aria-label={t.dismiss}
            title={t.dismiss}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      {hasUnknownState && (
        <Alert variant="warning" className="text-xs">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle className="font-semibold text-xs">
            {t.unknownTitle}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {t.unknownBody}
          </AlertDescription>
        </Alert>
      )}

      {operation?.status === "failed" && (
        <Alert variant="destructive" className="text-xs">
          <XCircle className="h-4 w-4" />
          <AlertTitle className="font-mono text-xs">
            {format(t.errorTitle, { code: operation.errorCode || "INTERNAL_ERROR" })}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {operation.errorCode === "OPERATION_AMBIGUOUS" ? t.errorUnconfirmed : operation.errorMessage || t.errorFallback}
          </AlertDescription>
        </Alert>
      )}

      {pollError && (
        <Alert variant="warning" className="text-xs">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle className="text-xs">{t.pollTitle}</AlertTitle>
          <AlertDescription className="text-xs">{pollError}</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2 pt-1">
        {!operation ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t.loading}</span>
          </div>
        ) : operation.steps.length === 0 ? (
          <div className="text-xs text-muted-foreground py-1">
            {format(t.noSteps, { status: t.status[operation.status] })}
          </div>
        ) : (
          <ol className="space-y-2">
            {operation.steps.map((step) => (
              <li
                key={step.id}
                className="flex items-start justify-between gap-3 rounded-md border bg-surface-2/20 px-3 py-2 text-xs"
              >
                <div className="flex items-start gap-2.5">
                  <div className="mt-0.5"><StepIcon status={step.status} /></div>
                  <div>
                    <div className="font-medium text-foreground">{step.label}</div>
                    {step.message && (
                      <p className="text-[11px] text-muted-foreground mt-0.5">{step.message}</p>
                    )}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-1 shrink-0">
                  <Badge variant={stepTone(step.status)}>
                    {t.step[step.status]}
                  </Badge>
                  {step.completedAt && (
                    <span className="text-[10px] font-mono text-muted-foreground">
                      {new Date(step.completedAt).toLocaleTimeString(locale)}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
