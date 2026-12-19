"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  BindSiteManagedServiceRequestSchema,
  ConfigureSiteAvailabilityInputSchema,
  CreateManagedServiceRequestSchema,
  MANAGED_SERVICE_NAME_PATTERN,
  MoveSiteInputSchema,
  WARM_FAILOVER_INTERVAL_MINUTES,
  isTerminalOperationStatus,
  type HaTier,
  type ManagedServiceDto,
  type ManagedServiceKind,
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
import { REPLICA_STATUS_TONE } from "@/components/app-stacks/workload-ha-panel";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { returnFocusToRowActions } from "@/components/ui/row-actions";
import { StatusPill } from "@/components/ui/status-pill";
import { ToggleSwitch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { format, type Messages } from "@/i18n";
import { useLocale } from "@/i18n/provider";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { followOperation, OPERATION_FOLLOW_LIMIT_MS } from "@/lib/follow-operation";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { randomUuid } from "@/lib/random-uuid";
import { cn } from "@/lib/utils";

const ConfigureIcon = ACTION_ICON.settings;
const MoveIcon = ACTION_ICON.move;
const RetryIcon = ACTION_ICON.retry;
const BindIcon = ACTION_ICON.add;
const UnlinkIcon = ACTION_ICON.unlink;

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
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

const SITE_EXTERNAL_KINDS = ["mariadb-ha", "s3-ha", "valkey-ha"] as const;
type SiteExternalKind = (typeof SITE_EXTERNAL_KINDS)[number];

const SITE_EXTERNAL_DEFAULT_PORT: Readonly<Record<SiteExternalKind, string>> = {
  "mariadb-ha": "3306",
  "s3-ha": "443",
  "valkey-ha": "6379",
};

interface ExternalDraftFields {
  kind: SiteExternalKind;
  name: string;
  endpointHost: string;
  endpointPort: string;
  databaseName: string;
  username: string;
  password: string;
  tlsRequired: boolean;
  bucket: string;
  region: string;
  endpointUrl: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretKey: string;
}

type BuildExternalResult =
  | { ok: true; candidate: Record<string, unknown> }
  | { ok: false; error: ResolvedAdminApiError };

function buildSiteExternalCandidate(
  clusterId: string,
  draft: ExternalDraftFields,
  m: Messages,
): BuildExternalResult {
  const ms = m.apps.managedServices;
  const cleanName = draft.name.trim().toLowerCase();
  if (!MANAGED_SERVICE_NAME_PATTERN.test(cleanName)) {
    return { ok: false, error: makeClientAdminError(ms.nameInvalid, "name") };
  }

  const cleanHost = draft.endpointHost.trim();
  if (!cleanHost) {
    return { ok: false, error: makeClientAdminError(ms.externalHostRequired, "endpointHost") };
  }

  const parsedPort = Number(draft.endpointPort.trim());
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    return { ok: false, error: makeClientAdminError(ms.externalPortInvalid, "endpointPort") };
  }

  if (draft.kind === "mariadb-ha") {
    const cleanDb = draft.databaseName.trim();
    const cleanUser = draft.username.trim();
    if (!cleanDb) {
      return { ok: false, error: makeClientAdminError(ms.externalDatabaseRequired, "databaseName") };
    }
    if (!cleanUser) {
      return { ok: false, error: makeClientAdminError(ms.externalUsernameRequired, "username") };
    }
    if (!draft.password) {
      return { ok: false, error: makeClientAdminError(ms.externalPasswordRequired, "password") };
    }
    return {
      ok: true,
      candidate: {
        clusterId,
        kind: draft.kind,
        name: cleanName,
        mode: "external",
        external: {
          endpointHost: cleanHost,
          endpointPort: parsedPort,
          databaseName: cleanDb,
          username: cleanUser,
          password: draft.password,
          tlsRequired: draft.tlsRequired,
        },
      },
    };
  }

  if (draft.kind === "s3-ha") {
    const cleanBucket = draft.bucket.trim();
    const cleanRegion = draft.region.trim();
    const cleanEndpointUrl = draft.endpointUrl.trim();
    const cleanAccessKey = draft.accessKeyId.trim();
    if (!cleanBucket) {
      return { ok: false, error: makeClientAdminError(ms.externalBucketRequired, "bucket") };
    }
    if (!cleanAccessKey) {
      return { ok: false, error: makeClientAdminError(ms.externalAccessKeyRequired, "accessKeyId") };
    }
    if (!draft.secretKey) {
      return { ok: false, error: makeClientAdminError(ms.externalSecretKeyRequired, "secretKey") };
    }
    return {
      ok: true,
      candidate: {
        clusterId,
        kind: draft.kind,
        name: cleanName,
        mode: "external",
        external: {
          endpointHost: cleanHost,
          endpointPort: parsedPort,
          bucket: cleanBucket,
          ...(cleanRegion ? { region: cleanRegion } : {}),
          ...(cleanEndpointUrl ? { endpointUrl: cleanEndpointUrl } : {}),
          forcePathStyle: draft.forcePathStyle,
          accessKeyId: cleanAccessKey,
          secretKey: draft.secretKey,
        },
      },
    };
  }

  if (!draft.password) {
    return { ok: false, error: makeClientAdminError(ms.externalPasswordRequired, "password") };
  }
  return {
    ok: true,
    candidate: {
      clusterId,
      kind: draft.kind,
      name: cleanName,
      mode: "external",
      external: {
        endpointHost: cleanHost,
        endpointPort: parsedPort,
        password: draft.password,
        tlsRequired: draft.tlsRequired,
      },
    },
  };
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
  const currentBindings = React.useMemo(
    () => availability.bindings ?? [],
    [availability.bindings],
  );
  const unboundExternalServices = React.useMemo(() => {
    const boundIds = new Set(currentBindings.map((item) => item.managedServiceId));
    return (availability.eligibleExternalServices ?? []).filter(
      (item) => !boundIds.has(item.id),
    );
  }, [availability.eligibleExternalServices, currentBindings]);
  const replicas = availability.replicas ?? [];

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [registerOpen, setRegisterOpen] = React.useState(false);
  const [moveOpen, setMoveOpen] = React.useState(false);
  const [regKind, setRegKind] = React.useState<SiteExternalKind>("mariadb-ha");
  const [regName, setRegName] = React.useState("");
  const [regHost, setRegHost] = React.useState("");
  const [regPort, setRegPort] = React.useState(SITE_EXTERNAL_DEFAULT_PORT["mariadb-ha"]);
  const [regDatabaseName, setRegDatabaseName] = React.useState("");
  const [regUsername, setRegUsername] = React.useState("");
  const [regPassword, setRegPassword] = React.useState("");
  const [regTlsRequired, setRegTlsRequired] = React.useState(true);
  const [regBucket, setRegBucket] = React.useState("");
  const [regRegion, setRegRegion] = React.useState("");
  const [regEndpointUrl, setRegEndpointUrl] = React.useState("");
  const [regForcePathStyle, setRegForcePathStyle] = React.useState(false);
  const [regAccessKeyId, setRegAccessKeyId] = React.useState("");
  const [regSecretKey, setRegSecretKey] = React.useState("");
  const [regError, setRegError] = React.useState<ResolvedAdminApiError | null>(null);
  const [draftTier, setDraftTier] = React.useState<HaTier>(initialAvailability.haTier);
  const [draftTargetId, setDraftTargetId] = React.useState<string>(() =>
    initialAvailability.warmFailoverTargetId ?? "",
  );
  const [draftInterval, setDraftInterval] = React.useState<WarmFailoverIntervalMinutes>(
    () => initialAvailability.warmFailoverIntervalMinutes ?? 15,
  );
  const [selectedExternalId, setSelectedExternalId] = React.useState<string>("");
  const [busyAction, setBusyAction] = React.useState<
    "save" | "bind" | "unbind" | "register" | null
  >(null);
  const [unbindingId, setUnbindingId] = React.useState<string | null>(null);
  const [formError, setFormError] = React.useState<ResolvedAdminApiError | null>(null);
  const [bindingError, setBindingError] = React.useState<ResolvedAdminApiError | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const busy = busyAction !== null;

  const effectiveSelectedExternalId = unboundExternalServices.some(
    (item) => item.id === selectedExternalId,
  )
    ? selectedExternalId
    : (unboundExternalServices[0]?.id ?? "");

  const keys = React.useRef<KeptKeys>({});
  // Synchronous mirror prevents duplicate mutations on rapid double-clicks.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function refreshAvailability() {
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/availability`,
        { method: "GET", cache: "no-store" },
      );
      if (!res.ok) return;
      const json = (await res.json().catch(() => null)) as
        | { data?: SiteAvailabilityDto }
        | null;
      if (mountedRef.current && json?.data) {
        setAvailability(json.data);
      }
    } catch {
      // Leave current snapshot visible; router.refresh() below reloads server props.
    }
  }

  function openDrawer() {
    setFormError(null);
    setDraftTier(availability.haTier);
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

  function clearRegisterSecrets() {
    setRegPassword("");
    setRegSecretKey("");
  }

  function resetRegisterForm() {
    setRegKind("mariadb-ha");
    setRegName("");
    setRegHost("");
    setRegPort(SITE_EXTERNAL_DEFAULT_PORT["mariadb-ha"]);
    setRegDatabaseName("");
    setRegUsername("");
    setRegPassword("");
    setRegTlsRequired(true);
    setRegBucket("");
    setRegRegion("");
    setRegEndpointUrl("");
    setRegForcePathStyle(false);
    setRegAccessKeyId("");
    setRegSecretKey("");
    setRegError(null);
  }

  function closeRegisterDrawer() {
    if (busyRef.current) return;
    clearRegisterSecrets();
    setRegError(null);
    setRegisterOpen(false);
  }

  async function handleRegisterExternal(ev: React.FormEvent) {
    ev.preventDefault();
    const clusterId = availability.clusterId;
    if (busyRef.current || !clusterId) return;
    setRegError(null);
    setNotice(null);

    const built = buildSiteExternalCandidate(
      clusterId,
      {
        kind: regKind,
        name: regName,
        endpointHost: regHost,
        endpointPort: regPort,
        databaseName: regDatabaseName,
        username: regUsername,
        password: regPassword,
        tlsRequired: regTlsRequired,
        bucket: regBucket,
        region: regRegion,
        endpointUrl: regEndpointUrl,
        forcePathStyle: regForcePathStyle,
        accessKeyId: regAccessKeyId,
        secretKey: regSecretKey,
      },
      m,
    );
    if (!built.ok) {
      setRegError(built.error);
      return;
    }

    const parsed = CreateManagedServiceRequestSchema.safeParse(built.candidate);
    if (!parsed.success) {
      const badUrl = parsed.error.issues.some((issue) => issue.path.includes("endpointUrl"));
      setRegError(
        makeClientAdminError(
          badUrl ? m.apps.managedServices.externalEndpointUrlInvalid : m.errors.VALIDATION_ERROR,
        ),
      );
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    // Avoid retaining plaintext external credentials in idempotency ref state or component state.
    const idempotencyKey = randomUuid();
    clearRegisterSecrets();

    busyRef.current = true;
    setBusyAction("register");
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/external-managed-services`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": idempotencyKey,
          },
          body: sentBody,
        },
      );
      const json = (await res.json().catch(() => null)) as
        | { data?: ManagedServiceDto }
        | null;
      if (!mountedRef.current) return;
      if (!res.ok || !json?.data) {
        setRegError(resolveAdminApiError(m, json));
        return;
      }

      const created = json.data;
      setRegisterOpen(false);
      resetRegisterForm();
      setSelectedExternalId(created.id);
      setBindingError(null);
      await refreshAvailability();
      if (!mountedRef.current) return;
      setNotice(format(av.registerExternalSuccess, { name: created.name }));
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setRegError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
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
        : draftTier === "active-active"
          ? {
              haTier: "active-active" as const,
              warmFailoverTargetId: null,
              warmFailoverIntervalMinutes: null,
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
    setBusyAction("save");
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
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleBind() {
    if (busyRef.current || !effectiveSelectedExternalId) return;
    setBindingError(null);
    setNotice(null);

    const parsed = BindSiteManagedServiceRequestSchema.safeParse({
      managedServiceId: effectiveSelectedExternalId,
    });
    if (!parsed.success) {
      setBindingError(makeClientAdminError(m.errors.VALIDATION_ERROR));
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `site:managed:bind:${siteId}:${effectiveSelectedExternalId}`;
    busyRef.current = true;
    setBusyAction("bind");
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/managed-services`,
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

      const json = (await res.json().catch(() => null)) as unknown;
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBindingError(resolveAdminApiError(m, json));
        return;
      }

      await refreshAvailability();
      if (!mountedRef.current) return;
      setNotice(av.boundNotice);
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setBindingError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function handleUnbind(managedServiceId: string) {
    if (busyRef.current) return;
    setBindingError(null);
    setNotice(null);

    const slot = `site:managed:unbind:${siteId}:${managedServiceId}`;
    busyRef.current = true;
    setBusyAction("unbind");
    setUnbindingId(managedServiceId);
    try {
      const res = await fetch(
        `/api/admin/sites/${encodeURIComponent(siteId)}/managed-services/${encodeURIComponent(managedServiceId)}`,
        {
          method: "DELETE",
          headers: {
            "X-CSRF-Token": csrfToken,
            "Idempotency-Key": keyFor(keys.current, slot, managedServiceId),
          },
        },
      );
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as unknown;
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBindingError(resolveAdminApiError(m, json));
        return;
      }

      await refreshAvailability();
      if (!mountedRef.current) return;
      setNotice(av.unboundNotice);
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setBindingError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusyAction(null);
        setUnbindingId(null);
      }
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
  const bindSelectId = `${baseId}-bind-external`;
  const moveHintId = `${baseId}-move-active-active-hint`;
  const isActiveActive = availability.haTier === "active-active";
  const canRegisterExternal = Boolean(availability.clusterId);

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
              disabled={busy || isActiveActive}
              aria-describedby={isActiveActive ? moveHintId : undefined}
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
        {isActiveActive ? (
          <p
            id={moveHintId}
            className="border-b border-border-soft px-5 py-2.5 text-caption text-muted"
          >
            {av.moveDisabledActiveActive}
          </p>
        ) : null}
        <Facts items={facts} />

        <div className="space-y-3 border-t border-border-soft px-5 py-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="text-section font-semibold text-foreground">
                {av.externalServicesTitle}
              </h3>
              <p className="text-caption text-muted">
                {av.externalServicesDescription}
              </p>
            </div>
            {canRegisterExternal ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setBindingError(null);
                  resetRegisterForm();
                  setRegisterOpen(true);
                }}
              >
                <BindIcon aria-hidden="true" />
                {av.registerExternalButton}
              </Button>
            ) : null}
          </div>

          <AdminApiErrorAlert error={bindingError} />

          {currentBindings.length === 0 ? (
            <p className="text-body text-muted">{av.noExternalBindings}</p>
          ) : (
            <ul className="divide-y divide-border-soft rounded-md border border-border-soft">
              {currentBindings.map((binding) => (
                <li
                  key={binding.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium text-body text-foreground">
                      {binding.managedServiceName}
                    </span>
                    <Tag>{m.apps.managedServices.kinds[binding.managedServiceKind]}</Tag>
                    <Tag>{av.modes[binding.managedServiceMode]}</Tag>
                    <Tag className="font-mono">{binding.envPrefix}</Tag>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleUnbind(binding.managedServiceId)}
                  >
                    <UnlinkIcon aria-hidden="true" />
                    {unbindingId === binding.managedServiceId ? av.unbinding : av.unbind}
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {unboundExternalServices.length > 0 ? (
            <div className="flex flex-wrap items-end gap-2 pt-1">
              <div className="min-w-56 flex-1 space-y-1.5">
                <Label htmlFor={bindSelectId}>{av.bindLabel}</Label>
                <NativeSelect
                  id={bindSelectId}
                  value={effectiveSelectedExternalId}
                  disabled={busy}
                  onChange={(ev) => {
                    setSelectedExternalId(ev.target.value);
                    setBindingError(null);
                  }}
                >
                  {unboundExternalServices.map((item) => (
                    <option key={item.id} value={item.id}>
                      {`${item.name} (${m.apps.managedServices.kinds[item.kind]})`}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !effectiveSelectedExternalId}
                onClick={() => void handleBind()}
              >
                <BindIcon aria-hidden="true" />
                {busyAction === "bind" ? av.binding : av.bind}
              </Button>
            </div>
          ) : null}
        </div>

        {replicas.length > 0 ? (
          <div className="border-t border-border-soft">
            <div className="px-5 pt-4 pb-2">
              <h3 className="text-section font-semibold text-foreground">
                {av.replicasTitle}
              </h3>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{av.replicaColIndex}</TableHead>
                  <TableHead>{av.replicaColServer}</TableHead>
                  <TableHead className={FROM_MD}>{av.replicaColFaultDomain}</TableHead>
                  <TableHead className={FROM_SM}>{av.replicaColRole}</TableHead>
                  <TableHead>{av.replicaColStatus}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {replicas.map((replica) => (
                  <TableRow key={replica.id}>
                    <TableCell className="font-mono tabular-nums">
                      {`#${replica.replicaIndex}`}
                    </TableCell>
                    <TableCell>
                      <Link
                        href={`/admin/hosts/${encodeURIComponent(replica.hostId)}`}
                        className={cn(
                          "font-mono text-caption text-foreground hover:underline",
                          FOCUS_RING,
                        )}
                      >
                        {replica.hostname ?? replica.hostId}
                      </Link>
                    </TableCell>
                    <TableCell className={FROM_MD}>
                      {replica.faultDomainName ?? replica.faultDomainId ?? av.facts.none}
                    </TableCell>
                    <TableCell className={FROM_SM}>
                      <Tag>{av.replicaRoles[replica.role]}</Tag>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={REPLICA_STATUS_TONE[replica.status]}>
                        {av.replicaStatuses[replica.status]}
                      </StatusPill>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : null}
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
                setDraftTier(ev.target.value as HaTier);
                setFormError(null);
              }}
            >
              <option value="single">{av.tiers.single}</option>
              <option value="warm-failover">{av.tiers["warm-failover"]}</option>
              <option value="active-active">{av.tiers["active-active"]}</option>
            </NativeSelect>
          </div>

          {draftTier === "active-active" ? (
            <Alert variant="warn" role="status">
              <AlertTriangle aria-hidden="true" className="size-4" />
              <AlertTitle>{av.activeActiveHintTitle}</AlertTitle>
              <AlertDescription>{av.activeActiveHintBody}</AlertDescription>
            </Alert>
          ) : null}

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

      {canRegisterExternal ? (
        <Drawer
          open={registerOpen}
          onOpenChange={(next) => {
            if (!next) closeRegisterDrawer();
            else setRegisterOpen(true);
          }}
          title={av.registerExternalTitle}
          description={av.registerExternalDescription}
        >
          <form onSubmit={handleRegisterExternal} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-reg-ext-kind`}>
                {m.apps.managedServices.kindLabel}
              </Label>
              <NativeSelect
                id={`${baseId}-reg-ext-kind`}
                value={regKind}
                disabled={busy}
                onChange={(ev) => {
                  const nextKind = ev.target.value as ManagedServiceKind;
                  if ((SITE_EXTERNAL_KINDS as readonly string[]).includes(nextKind)) {
                    const typedKind = nextKind as SiteExternalKind;
                    setRegKind(typedKind);
                    setRegPort(SITE_EXTERNAL_DEFAULT_PORT[typedKind]);
                    clearRegisterSecrets();
                    setRegError(null);
                  }
                }}
              >
                {SITE_EXTERNAL_KINDS.map((optionKind) => (
                  <option key={optionKind} value={optionKind}>
                    {m.apps.managedServices.kinds[optionKind]}
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${baseId}-reg-ext-name`}>
                {m.apps.managedServices.nameLabel}
              </Label>
              <Input
                id={`${baseId}-reg-ext-name`}
                type="text"
                value={regName}
                onChange={(ev) => setRegName(ev.target.value)}
                className="font-mono"
                maxLength={63}
                disabled={busy}
              />
              <p className="text-caption text-muted">
                {m.apps.managedServices.nameHint}
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor={`${baseId}-reg-ext-host`}>
                  {m.apps.managedServices.externalHostLabel}
                </Label>
                <Input
                  id={`${baseId}-reg-ext-host`}
                  type="text"
                  value={regHost}
                  onChange={(ev) => setRegHost(ev.target.value)}
                  className="font-mono"
                  maxLength={253}
                  disabled={busy}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-reg-ext-port`}>
                  {m.apps.managedServices.externalPortLabel}
                </Label>
                <Input
                  id={`${baseId}-reg-ext-port`}
                  type="number"
                  min={1}
                  max={65535}
                  inputMode="numeric"
                  value={regPort}
                  onChange={(ev) => setRegPort(ev.target.value)}
                  className="font-mono tabular-nums"
                  disabled={busy}
                />
              </div>
            </div>

            {regKind === "mariadb-ha" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-db`}>
                    {m.apps.managedServices.externalDatabaseLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-db`}
                    type="text"
                    value={regDatabaseName}
                    onChange={(ev) => setRegDatabaseName(ev.target.value)}
                    className="font-mono"
                    maxLength={128}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-user`}>
                    {m.apps.managedServices.externalUsernameLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-user`}
                    type="text"
                    autoComplete="off"
                    value={regUsername}
                    onChange={(ev) => setRegUsername(ev.target.value)}
                    className="font-mono"
                    maxLength={128}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-pass`}>
                    {m.apps.managedServices.externalPasswordLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-pass`}
                    type="password"
                    autoComplete="new-password"
                    value={regPassword}
                    onChange={(ev) => setRegPassword(ev.target.value)}
                    maxLength={512}
                    disabled={busy}
                  />
                </div>
                <ToggleSwitch
                  id={`${baseId}-reg-ext-tls`}
                  checked={regTlsRequired}
                  onChange={setRegTlsRequired}
                  disabled={busy}
                  label={m.apps.managedServices.externalTlsLabel}
                  description={m.apps.managedServices.externalTlsDescription}
                />
              </>
            ) : null}

            {regKind === "s3-ha" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-bucket`}>
                    {m.apps.managedServices.externalBucketLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-bucket`}
                    type="text"
                    value={regBucket}
                    onChange={(ev) => setRegBucket(ev.target.value)}
                    className="font-mono"
                    maxLength={255}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-region`}>
                    {m.apps.managedServices.externalRegionLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-region`}
                    type="text"
                    value={regRegion}
                    onChange={(ev) => setRegRegion(ev.target.value)}
                    className="font-mono"
                    maxLength={64}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-endpoint-url`}>
                    {m.apps.managedServices.externalEndpointUrlLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-endpoint-url`}
                    type="url"
                    value={regEndpointUrl}
                    onChange={(ev) => setRegEndpointUrl(ev.target.value)}
                    className="font-mono"
                    maxLength={512}
                    disabled={busy}
                  />
                </div>
                <ToggleSwitch
                  id={`${baseId}-reg-ext-path-style`}
                  checked={regForcePathStyle}
                  onChange={setRegForcePathStyle}
                  disabled={busy}
                  label={m.apps.managedServices.externalForcePathStyleLabel}
                  description={m.apps.managedServices.externalForcePathStyleDescription}
                />
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-access-key`}>
                    {m.apps.managedServices.externalAccessKeyLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-access-key`}
                    type="text"
                    autoComplete="off"
                    value={regAccessKeyId}
                    onChange={(ev) => setRegAccessKeyId(ev.target.value)}
                    className="font-mono"
                    maxLength={256}
                    disabled={busy}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-secret-key`}>
                    {m.apps.managedServices.externalSecretKeyLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-secret-key`}
                    type="password"
                    autoComplete="new-password"
                    value={regSecretKey}
                    onChange={(ev) => setRegSecretKey(ev.target.value)}
                    maxLength={512}
                    disabled={busy}
                  />
                </div>
              </>
            ) : null}

            {regKind === "valkey-ha" ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${baseId}-reg-ext-pass`}>
                    {m.apps.managedServices.externalPasswordLabel}
                  </Label>
                  <Input
                    id={`${baseId}-reg-ext-pass`}
                    type="password"
                    autoComplete="new-password"
                    value={regPassword}
                    onChange={(ev) => setRegPassword(ev.target.value)}
                    maxLength={512}
                    disabled={busy}
                  />
                </div>
                <ToggleSwitch
                  id={`${baseId}-reg-ext-tls`}
                  checked={regTlsRequired}
                  onChange={setRegTlsRequired}
                  disabled={busy}
                  label={m.apps.managedServices.externalTlsLabel}
                  description={m.apps.managedServices.externalTlsDescription}
                />
              </>
            ) : null}

            <AdminApiErrorAlert error={regError} />

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={closeRegisterDrawer}
              >
                {av.cancel}
              </Button>
              <Button type="submit" disabled={busy}>
                {busyAction === "register"
                  ? av.registerExternalSubmitting
                  : av.registerExternalSubmit}
              </Button>
            </div>
          </form>
        </Drawer>
      ) : null}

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
