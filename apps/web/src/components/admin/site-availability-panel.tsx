"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ConfigureSiteAvailabilityInputSchema,
  MoveSiteInputSchema,
  WARM_FAILOVER_INTERVAL_MINUTES,
  isTerminalOperationStatus,
  type OperationDto,
  type OperationStatus,
  type SiteAvailabilityDto,
  type SiteAvailabilityS3TargetDto,
  type SiteAvailabilityTargetHostDto,
  type SiteMoveAcceptedDto,
  type WarmFailoverIntervalMinutes,
} from "@hosting-panel/contracts";
import { AlertTriangle } from "lucide-react";
import {
  AdminApiErrorAlert,
  makeClientAdminError,
} from "@/components/admin/admin-api-error-alert";
import { LocalTime } from "@/components/shared/local-time";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Drawer } from "@/components/ui/drawer";
import { Facts, type Fact } from "@/components/ui/facts";
import { FOCUS_RING } from "@/components/ui/focus";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { format, type Messages } from "@/i18n";
import { useLocale } from "@/i18n/provider";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { followOperation, OPERATION_FOLLOW_LIMIT_MS } from "@/lib/follow-operation";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { cn } from "@/lib/utils";

const ConfigureIcon = ACTION_ICON.settings;
const MoveIcon = ACTION_ICON.move;
const RetryIcon = ACTION_ICON.retry;

const CODE_FACT = "font-mono text-body font-medium";

function firstSelectableHostId(
  hosts: readonly SiteAvailabilityTargetHostDto[],
  currentHostId?: string | null,
): string {
  const match = hosts.find(
    (candidate) => candidate.tunnelConnected && candidate.hostId !== currentHostId,
  );
  return match?.hostId ?? "";
}

function formatTargetHostLabel(
  host: SiteAvailabilityTargetHostDto,
  m: Messages,
): string {
  const mv = m.admin.sites.move;
  const base = host.faultDomainName
    ? format(mv.targetHostWithDomain, {
        name: host.name,
        hostname: host.hostname,
        domain: host.faultDomainName,
      })
    : format(mv.targetHostOption, { name: host.name, hostname: host.hostname });
  return host.tunnelConnected
    ? base
    : `${base} (${m.admin.hosts.tunnel.disconnected})`;
}

function formatS3TargetLabel(
  target: SiteAvailabilityS3TargetDto,
  m: Messages,
): string {
  const av = m.admin.sites.availability;
  const domainHint = target.distinctFaultDomain
    ? av.targetDistinctBadge
    : av.targetSameDomainBadge;
  return `${target.name} (${domainHint})`;
}

function parseInterval(value: string): WarmFailoverIntervalMinutes {
  const parsed = Number(value);
  return (WARM_FAILOVER_INTERVAL_MINUTES as readonly number[]).includes(parsed)
    ? (parsed as WarmFailoverIntervalMinutes)
    : 15;
}

function intervalLabel(
  interval: WarmFailoverIntervalMinutes | null,
  m: Messages,
): string {
  const av = m.admin.sites.availability;
  if (interval === null) return av.facts.none;
  return av.intervals[String(interval) as keyof typeof av.intervals] ?? String(interval);
}

export interface MoveSiteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  siteId: string;
  siteName: string;
  currentHostId?: string | null;
  initialAvailability?: SiteAvailabilityDto | null;
  eligibleTargetHosts?: readonly SiteAvailabilityTargetHostDto[];
  eligibleS3Targets?: readonly SiteAvailabilityS3TargetDto[];
  csrfToken: string;
  m: Messages;
  onMoved?: () => void;
}

/**
 * Reusable confirmation dialog for relocating a managed site to another eligible worker server
 * via S3 snapshot/restore, lazily loading availability options when opened from `/admin/sites`.
 */
export function MoveSiteDialog({
  open,
  onOpenChange,
  siteId,
  siteName,
  currentHostId = null,
  initialAvailability = null,
  eligibleTargetHosts,
  eligibleS3Targets,
  csrfToken,
  m,
  onMoved,
}: MoveSiteDialogProps) {
  const router = useRouter();
  const baseId = React.useId();
  const av = m.admin.sites.availability;
  const mv = m.admin.sites.move;

  const hasPreloadedLists =
    eligibleTargetHosts !== undefined ||
    eligibleS3Targets !== undefined ||
    initialAvailability !== null;

  const [loadedAvailability, setLoadedAvailability] = React.useState<SiteAvailabilityDto | null>(
    initialAvailability,
  );
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const effectiveCurrentHostId =
    currentHostId ?? loadedAvailability?.hostId ?? initialAvailability?.hostId ?? null;
  const rawHosts = React.useMemo(
    () =>
      eligibleTargetHosts ??
      loadedAvailability?.eligibleTargetHosts ??
      initialAvailability?.eligibleTargetHosts ??
      [],
    [eligibleTargetHosts, loadedAvailability, initialAvailability],
  );
  const filteredHosts = React.useMemo(
    () => rawHosts.filter((host) => host.hostId !== effectiveCurrentHostId),
    [rawHosts, effectiveCurrentHostId],
  );
  const rawS3Targets = React.useMemo(
    () =>
      eligibleS3Targets ??
      loadedAvailability?.eligibleS3Targets ??
      initialAvailability?.eligibleS3Targets ??
      [],
    [eligibleS3Targets, loadedAvailability, initialAvailability],
  );
  const enabledS3Targets = React.useMemo(
    () => rawS3Targets.filter((target) => target.enabled),
    [rawS3Targets],
  );

  const [targetHostId, setTargetHostId] = React.useState<string>(() =>
    firstSelectableHostId(rawHosts, currentHostId ?? initialAvailability?.hostId ?? null),
  );
  const [backupTargetId, setBackupTargetId] = React.useState<string>("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<ResolvedAdminApiError | null>(null);
  const [moveOpId, setMoveOpId] = React.useState<string | null>(null);
  const [moveStatus, setMoveStatus] = React.useState<OperationStatus | null>(null);
  const [movePhase, setMovePhase] = React.useState<
    "idle" | "running" | "succeeded" | "failed" | "unknown"
  >("idle");
  const [moveDetail, setMoveDetail] = React.useState<string | null>(null);

  const keys = React.useRef<KeptKeys>({});
  // Synchronous mirror prevents duplicate mutations on rapid double-clicks before re-render.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const loadSeqRef = React.useRef(0);
  const cancelFollowRef = React.useRef<(() => void) | null>(null);
  const wasOpenRef = React.useRef(false);
  const lastSiteIdRef = React.useRef("");

  const stopFollowing = React.useCallback(() => {
    if (cancelFollowRef.current) {
      cancelFollowRef.current();
      cancelFollowRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (cancelFollowRef.current) {
        cancelFollowRef.current();
        cancelFollowRef.current = null;
      }
    };
  }, []);

  const loadAvailability = React.useCallback(
    async (targetSiteId: string) => {
      if (!targetSiteId) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch(
          `/api/admin/sites/${encodeURIComponent(targetSiteId)}/availability`,
          { method: "GET", cache: "no-store" },
        );
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const json = (await res.json().catch(() => null)) as
          | { data?: SiteAvailabilityDto }
          | null;
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        if (!res.ok || !json?.data) {
          setLoadError(av.loadError);
          return;
        }
        setLoadedAvailability(json.data);
        setTargetHostId(
          firstSelectableHostId(json.data.eligibleTargetHosts, json.data.hostId),
        );
      } catch {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setLoadError(av.loadError);
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [av.loadError],
  );

  React.useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const siteChanged = open && siteId !== lastSiteIdRef.current;
    wasOpenRef.current = open;
    lastSiteIdRef.current = siteId;

    if (!open) {
      loadSeqRef.current += 1;
      stopFollowing();
      return;
    }
    if (!justOpened && !siteChanged) return;

    stopFollowing();
    setError(null);
    setLoadError(null);
    setMoveOpId(null);
    setMoveStatus(null);
    setMovePhase("idle");
    setMoveDetail(null);
    setBackupTargetId("");

    if (hasPreloadedLists) {
      setLoadedAvailability(initialAvailability);
      setTargetHostId(
        firstSelectableHostId(
          eligibleTargetHosts ?? initialAvailability?.eligibleTargetHosts ?? [],
          currentHostId ?? initialAvailability?.hostId ?? null,
        ),
      );
      setLoading(false);
    } else if (siteId) {
      setLoadedAvailability(null);
      setTargetHostId("");
      void loadAvailability(siteId);
    }
  }, [
    open,
    siteId,
    hasPreloadedLists,
    initialAvailability,
    eligibleTargetHosts,
    currentHostId,
    loadAvailability,
    stopFollowing,
  ]);

  const startFollowing = React.useCallback(
    (operationId: string) => {
      stopFollowing();
      cancelFollowRef.current = followOperation({
        url: `/api/admin/operations/${encodeURIComponent(operationId)}`,
        intervalMs: 1500,
        immediate: false,
        limitMs: OPERATION_FOLLOW_LIMIT_MS,
        onOperation: (op: OperationDto) => {
          if (!mountedRef.current) return;
          setMoveStatus(op.status);
          if (op.status === "unknown") {
            stopFollowing();
            setMovePhase("unknown");
            setMoveDetail(op.errorMessage ?? op.errorCode ?? null);
            router.refresh();
            return;
          }
          if (!isTerminalOperationStatus(op.status)) return;
          stopFollowing();
          if (op.status === "succeeded") {
            setMovePhase("succeeded");
            setMoveDetail(null);
            onMoved?.();
            router.refresh();
          } else {
            setMovePhase("failed");
            setMoveDetail(op.errorMessage ?? op.errorCode ?? null);
          }
        },
        onTrouble: (kind) => {
          if (!mountedRef.current) return;
          setMoveDetail(
            kind === "offline"
              ? m.admin.operation.pollOffline
              : m.admin.operation.pollFailed,
          );
        },
        onRefused: (status) => {
          if (!mountedRef.current) return;
          stopFollowing();
          setMovePhase("failed");
          setMoveDetail(
            status === 401 ? m.errors.UNAUTHENTICATED : m.admin.operation.pollFailed,
          );
        },
        onGiveUp: () => {
          if (!mountedRef.current) return;
          stopFollowing();
          setMovePhase("unknown");
          setMoveDetail(m.admin.operation.slow);
        },
      });
    },
    [stopFollowing, onMoved, router, m.admin.operation, m.errors.UNAUTHENTICATED],
  );

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (
      busyRef.current ||
      !siteId ||
      movePhase === "running" ||
      movePhase === "unknown"
    ) {
      return;
    }
    setError(null);

    const cleanTarget = targetHostId.trim();
    if (!cleanTarget) {
      setError(makeClientAdminError(mv.targetRequired, "targetHostId"));
      return;
    }

    const cleanBackup = backupTargetId.trim();
    const candidate = {
      targetHostId: cleanTarget,
      ...(cleanBackup ? { backupTargetId: cleanBackup } : {}),
    };
    const parsed = MoveSiteInputSchema.safeParse(candidate);
    if (!parsed.success) {
      setError(makeClientAdminError(mv.targetRequired, "targetHostId"));
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `site:move:${siteId}`;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/move`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": keyFor(keys.current, slot, sentBody),
          },
          body: sentBody,
        },
      );
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as
        | { data?: SiteMoveAcceptedDto }
        | null;
      if (!mountedRef.current) return;
      if (!res.ok || !json?.data?.operationId) {
        setError(resolveAdminApiError(m, json));
        return;
      }

      const accepted = json.data;
      setMoveOpId(accepted.operationId);
      setMoveStatus(accepted.status);
      setMovePhase("running");
      setMoveDetail(null);
      startFollowing(accepted.operationId);
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  const targetSelectId = `${baseId}-move-target-host`;
  const backupSelectId = `${baseId}-move-backup-target`;
  const hasConnectedTarget = filteredHosts.some((host) => host.tunnelConnected);
  const hasEnabledS3Target = enabledS3Targets.length > 0;
  const canSubmit =
    !loading &&
    !loadError &&
    !busy &&
    movePhase !== "running" &&
    movePhase !== "succeeded" &&
    movePhase !== "unknown" &&
    hasConnectedTarget &&
    hasEnabledS3Target &&
    targetHostId.trim().length > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) {
          stopFollowing();
          setError(null);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        <DialogHeader>
          <DialogTitle>{format(mv.dialogTitle, { site: siteName })}</DialogTitle>
          <DialogDescription>{mv.dialogDescription}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {loading ? (
            <p role="status" className="text-body text-muted">
              {av.loading}
            </p>
          ) : loadError ? (
            <Alert variant="down" role="alert">
              <AlertDescription className="space-y-3">
                <p>{loadError}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void loadAvailability(siteId)}
                >
                  <RetryIcon aria-hidden="true" />
                  {av.retry}
                </Button>
              </AlertDescription>
            </Alert>
          ) : movePhase === "running" && moveOpId ? (
            <Alert variant="idle" role="status">
              <AlertTitle>{mv.progressTitle}</AlertTitle>
              <AlertDescription className="space-y-1">
                <p>{mv.inProgressNotice}</p>
                {moveStatus ? (
                  <p className="text-caption text-muted">
                    {m.admin.operation.status[moveStatus]}
                  </p>
                ) : null}
                <p className="font-mono text-caption text-muted">{moveOpId}</p>
                {moveDetail ? (
                  <p className="text-caption text-down">{moveDetail}</p>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : movePhase === "succeeded" ? (
            <Alert variant="ok" role="status">
              <AlertDescription>{mv.succeededNotice}</AlertDescription>
            </Alert>
          ) : movePhase === "failed" ? (
            <Alert variant="down" role="alert">
              <AlertDescription className="space-y-1">
                <p>{mv.failedNotice}</p>
                {moveDetail ? (
                  <p className="font-mono text-caption">{moveDetail}</p>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : movePhase === "unknown" ? (
            <Alert variant="warn" role="status">
              <AlertTriangle aria-hidden="true" className="size-4" />
              <AlertDescription className="space-y-1">
                <p>{mv.unknownNotice}</p>
                {moveOpId ? (
                  <p className="font-mono text-caption text-muted">{moveOpId}</p>
                ) : null}
                {moveDetail ? (
                  <p className="font-mono text-caption">{moveDetail}</p>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              {!hasConnectedTarget ? (
                <Alert variant="warn" role="status">
                  <AlertDescription>{mv.noTargetsHint}</AlertDescription>
                </Alert>
              ) : null}

              {enabledS3Targets.length === 0 ? (
                <Alert variant="warn" role="status">
                  <AlertDescription>{mv.noS3TargetsHint}</AlertDescription>
                </Alert>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor={targetSelectId}>{mv.targetHostLabel}</Label>
                <NativeSelect
                  id={targetSelectId}
                  value={targetHostId}
                  disabled={busy || filteredHosts.length === 0}
                  aria-invalid={hasFieldError(error, "targetHostId") || undefined}
                  onChange={(ev) => {
                    setTargetHostId(ev.target.value);
                    setError(null);
                  }}
                >
                  <option value="">{mv.targetHostPlaceholder}</option>
                  {filteredHosts.map((host) => (
                    <option
                      key={host.hostId}
                      value={host.hostId}
                      disabled={!host.tunnelConnected}
                    >
                      {formatTargetHostLabel(host, m)}
                    </option>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={backupSelectId}>{mv.backupTargetLabel}</Label>
                <NativeSelect
                  id={backupSelectId}
                  value={backupTargetId}
                  disabled={busy || enabledS3Targets.length === 0}
                  aria-invalid={hasFieldError(error, "backupTargetId") || undefined}
                  onChange={(ev) => {
                    setBackupTargetId(ev.target.value);
                    setError(null);
                  }}
                >
                  <option value="">{mv.backupTargetAuto}</option>
                  {enabledS3Targets.map((target) => (
                    <option key={target.id} value={target.id}>
                      {formatS3TargetLabel(target, m)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </>
          )}

          <AdminApiErrorAlert error={error} />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                stopFollowing();
                setError(null);
                onOpenChange(false);
              }}
            >
              {movePhase === "succeeded" || movePhase === "unknown"
                ? m.common.close
                : mv.cancel}
            </Button>
            {movePhase !== "succeeded" && movePhase !== "unknown" ? (
              <Button type="submit" disabled={!canSubmit}>
                {busy ? mv.moving : mv.confirm}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface SiteAvailabilityPanelProps {
  siteId: string;
  siteName: string;
  initialAvailability: SiteAvailabilityDto;
  csrfToken: string;
  m: Messages;
}

/**
 * Admin-only panel mounted on a site's Overview page during an active support visit.
 * Displays HA tier, warm-failover S3 sync schedule, current server placement, and provides
 * a configuration drawer plus a reusable cross-host move dialog.
 */
export function SiteAvailabilityPanel({
  siteId,
  siteName,
  initialAvailability,
  csrfToken,
  m,
}: SiteAvailabilityPanelProps) {
  const router = useRouter();
  const locale = useLocale();
  const baseId = React.useId();
  const av = m.admin.sites.availability;
  const mv = m.admin.sites.move;

  const [availability, setAvailability] = React.useState<SiteAvailabilityDto>(
    initialAvailability,
  );
  React.useEffect(() => {
    setAvailability(initialAvailability);
  }, [initialAvailability]);

  const enabledS3Targets = React.useMemo(
    () => availability.eligibleS3Targets.filter((target) => target.enabled),
    [availability.eligibleS3Targets],
  );

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [moveOpen, setMoveOpen] = React.useState(false);
  const [draftTier, setDraftTier] = React.useState<"single" | "warm-failover">(() =>
    initialAvailability.haTier === "warm-failover" ? "warm-failover" : "single",
  );
  const [draftTargetId, setDraftTargetId] = React.useState<string>(() =>
    initialAvailability.warmFailoverTargetId ?? "",
  );
  const [draftInterval, setDraftInterval] = React.useState<WarmFailoverIntervalMinutes>(
    () => initialAvailability.warmFailoverIntervalMinutes ?? 15,
  );
  const [busy, setBusy] = React.useState(false);
  const [formError, setFormError] = React.useState<ResolvedAdminApiError | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const keys = React.useRef<KeptKeys>({});
  // Synchronous mirror prevents duplicate PUT requests on rapid double-clicks.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function openDrawer() {
    setFormError(null);
    setDraftTier(availability.haTier === "warm-failover" ? "warm-failover" : "single");
    const preferredTarget =
      availability.warmFailoverTargetId ??
      enabledS3Targets.find((target) => target.distinctFaultDomain)?.id ??
      enabledS3Targets[0]?.id ??
      "";
    setDraftTargetId(preferredTarget);
    setDraftInterval(availability.warmFailoverIntervalMinutes ?? 15);
    setDrawerOpen(true);
  }

  function closeDrawer() {
    if (busyRef.current) return;
    setDrawerOpen(false);
    setFormError(null);
  }

  async function handleSave(ev: React.FormEvent) {
    ev.preventDefault();
    if (busyRef.current) return;
    setFormError(null);
    setNotice(null);

    if (draftTier === "warm-failover" && !draftTargetId.trim()) {
      setFormError(makeClientAdminError(av.targetRequired, "warmFailoverTargetId"));
      return;
    }

    const candidate =
      draftTier === "warm-failover"
        ? {
            haTier: "warm-failover" as const,
            warmFailoverTargetId: draftTargetId.trim(),
            warmFailoverIntervalMinutes: draftInterval,
          }
        : {
            haTier: "single" as const,
            warmFailoverTargetId: null,
            warmFailoverIntervalMinutes: null,
          };

    const parsed = ConfigureSiteAvailabilityInputSchema.safeParse(candidate);
    if (!parsed.success) {
      setFormError(makeClientAdminError(av.errorNotice));
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `site:availability:${siteId}`;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/availability`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": keyFor(keys.current, slot, sentBody),
          },
          body: sentBody,
        },
      );
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as
        | { data?: SiteAvailabilityDto }
        | null;
      if (!mountedRef.current) return;
      if (!res.ok || !json?.data) {
        setFormError(resolveAdminApiError(m, json));
        return;
      }

      setAvailability(json.data);
      setDrawerOpen(false);
      setNotice(av.savedNotice);
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setFormError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  const facts: Fact[] = [
    {
      label: av.tierLabel,
      value: <Tag>{av.tiers[availability.haTier]}</Tag>,
    },
    {
      label: av.facts.currentServer,
      value: availability.hostId ? (
        <Link
          href={`/admin/hosts/${encodeURIComponent(availability.hostId)}`}
          className={cn(CODE_FACT, "text-foreground hover:underline", FOCUS_RING)}
        >
          {availability.hostHostname ?? availability.hostName ?? availability.hostId}
        </Link>
      ) : (
        <span className="text-body font-normal text-muted">
          {av.facts.unassigned}
        </span>
      ),
      ...(availability.faultDomainName
        ? { context: availability.faultDomainName }
        : {}),
    },
    {
      label: av.facts.healthyWorkers,
      value: (
        <span className="font-mono tabular-nums">
          {availability.healthyWorkerCount}
        </span>
      ),
    },
    {
      label: av.facts.fencingEpoch,
      value: (
        <span className="font-mono tabular-nums">
          {availability.fencingEpoch}
        </span>
      ),
    },
    ...(availability.haTier === "warm-failover"
      ? [
          {
            label: av.facts.syncTarget,
            value: (
              <span className="text-body font-medium text-foreground">
                {availability.warmFailoverTargetName ??
                  availability.warmFailoverTargetId ??
                  av.facts.none}
              </span>
            ),
          },
          {
            label: av.facts.syncInterval,
            value: (
              <span className="text-body font-medium text-foreground">
                {intervalLabel(availability.warmFailoverIntervalMinutes, m)}
              </span>
            ),
          },
          {
            label: av.facts.lastSync,
            value: availability.lastWarmSyncAt ? (
              <LocalTime
                iso={availability.lastWarmSyncAt}
                locale={locale}
                className="font-mono text-body font-normal tabular-nums"
              />
            ) : (
              <span className="text-body font-normal text-muted">
                {av.facts.never}
              </span>
            ),
          },
        ]
      : []),
  ];

  const tierSelectId = `${baseId}-tier`;
  const targetSelectId = `${baseId}-target`;
  const intervalSelectId = `${baseId}-interval`;

  return (
    <>
      <Panel
        title={av.title}
        description={av.description}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={openDrawer}
            >
              <ConfigureIcon aria-hidden="true" />
              {av.configure}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setMoveOpen(true)}
            >
              <MoveIcon aria-hidden="true" />
              {mv.button}
            </Button>
          </>
        }
      >
        {notice ? (
          <div className="border-b px-5 py-3">
            <Alert variant="ok" role="status">
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          </div>
        ) : null}
        <Facts items={facts} />
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(next) => {
          if (!next) closeDrawer();
          else setDrawerOpen(true);
        }}
        title={av.drawerTitle}
        description={av.drawerDescription}
      >
        <form onSubmit={handleSave} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor={tierSelectId}>{av.tierFieldLabel}</Label>
            <NativeSelect
              id={tierSelectId}
              value={draftTier}
              disabled={busy}
              onChange={(ev) => {
                setDraftTier(ev.target.value as "single" | "warm-failover");
                setFormError(null);
              }}
            >
              <option value="single">{av.tiers.single}</option>
              <option value="warm-failover">{av.tiers["warm-failover"]}</option>
            </NativeSelect>
          </div>

          {draftTier === "warm-failover" ? (
            <>
              <Alert variant="warn" role="status">
                <AlertTriangle aria-hidden="true" className="size-4" />
                <AlertTitle>{av.policyHintTitle}</AlertTitle>
                <AlertDescription>{av.policyHintBody}</AlertDescription>
              </Alert>

              <div className="space-y-1.5">
                <Label htmlFor={targetSelectId}>{av.targetFieldLabel}</Label>
                <NativeSelect
                  id={targetSelectId}
                  value={draftTargetId}
                  disabled={busy || enabledS3Targets.length === 0}
                  aria-invalid={
                    hasFieldError(formError, "warmFailoverTargetId") || undefined
                  }
                  onChange={(ev) => {
                    setDraftTargetId(ev.target.value);
                    setFormError(null);
                  }}
                >
                  <option value="">{av.targetPlaceholder}</option>
                  {enabledS3Targets.map((target) => (
                    <option key={target.id} value={target.id}>
                      {formatS3TargetLabel(target, m)}
                    </option>
                  ))}
                </NativeSelect>
                {enabledS3Targets.length === 0 ? (
                  <p className="text-caption text-muted">{av.noS3TargetsHint}</p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={intervalSelectId}>{av.intervalFieldLabel}</Label>
                <NativeSelect
                  id={intervalSelectId}
                  value={String(draftInterval)}
                  disabled={busy}
                  onChange={(ev) => {
                    setDraftInterval(parseInterval(ev.target.value));
                    setFormError(null);
                  }}
                >
                  {WARM_FAILOVER_INTERVAL_MINUTES.map((interval) => (
                    <option key={interval} value={String(interval)}>
                      {intervalLabel(interval, m)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </>
          ) : null}

          <AdminApiErrorAlert error={formError} />

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={closeDrawer}
            >
              {av.cancel}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? av.saving : av.saveSubmit}
            </Button>
          </div>
        </form>
      </Drawer>

      <MoveSiteDialog
        open={moveOpen}
        onOpenChange={setMoveOpen}
        siteId={siteId}
        siteName={siteName}
        currentHostId={availability.hostId}
        initialAvailability={availability}
        eligibleTargetHosts={availability.eligibleTargetHosts}
        eligibleS3Targets={availability.eligibleS3Targets}
        csrfToken={csrfToken}
        m={m}
        onMoved={() => router.refresh()}
      />
    </>
  );
}
