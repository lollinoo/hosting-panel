"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  DrainHostInputSchema,
  type HostDrainAcceptedDto,
  type HostDto,
} from "@hosting-panel/contracts";
import {
  AdminApiErrorAlert,
  makeClientAdminError,
} from "@/components/admin/admin-api-error-alert";
import { OperationTimeline } from "@/components/shared/operation-timeline";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Facts } from "@/components/ui/facts";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { format, type Messages } from "@/i18n";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const DrainIcon = ACTION_ICON.move;
const ResumeIcon = ACTION_ICON.start;

export interface HostDrainPanelProps {
  host: HostDto;
  hostedSites: readonly { id: string; name: string; status: string }[];
  peerHosts: readonly HostDto[];
  s3Targets: readonly { id: string; name: string; enabled: boolean }[];
  csrfToken: string;
  m: Messages;
}

function isEligiblePeerHost(peer: HostDto, host: HostDto): boolean {
  if (peer.id === host.id) return false;
  const hostClusterId = host.clusterId ?? null;
  if (hostClusterId !== null && (peer.clusterId ?? null) !== hostClusterId) {
    return false;
  }
  if (peer.status !== "ready") return false;
  if (peer.enrollmentStatus !== undefined && peer.enrollmentStatus !== "enrolled") {
    return false;
  }
  if (peer.nodeRoles?.length && !peer.nodeRoles.includes("worker")) {
    return false;
  }
  if (peer.transportMode === "remote-outbound" && peer.tunnelConnected !== true) {
    return false;
  }
  return true;
}

function formatPeerHostLabel(peer: HostDto, m: Messages): string {
  const mv = m.admin.sites.move;
  const domain = peer.faultDomainName ?? peer.faultDomainId;
  return domain
    ? format(mv.targetHostWithDomain, {
        name: peer.name,
        hostname: peer.hostname,
        domain,
      })
    : format(mv.targetHostOption, { name: peer.name, hostname: peer.hostname });
}

/**
 * Host detail panel for draining and evacuating hosted sites onto healthy peer workers
 * and resuming drained servers back into Ready rotation.
 */
export function HostDrainPanel({
  host,
  hostedSites,
  peerHosts,
  s3Targets,
  csrfToken,
  m,
}: HostDrainPanelProps) {
  const router = useRouter();
  const baseId = React.useId();
  const dr = m.admin.hosts.drain;

  const [drainOpen, setDrainOpen] = React.useState(false);
  const [resumeOpen, setResumeOpen] = React.useState(false);
  const [targetHostId, setTargetHostId] = React.useState("");
  const [backupTargetId, setBackupTargetId] = React.useState("");
  const [busy, setBusy] = React.useState<"drain" | "resume" | null>(null);
  const [drainError, setDrainError] = React.useState<ResolvedAdminApiError | null>(null);
  const [resumeError, setResumeError] = React.useState<ResolvedAdminApiError | null>(null);
  const [notice, setNotice] = React.useState<{
    tone: "ok" | "down";
    text: string;
  } | null>(null);
  const [drainOpId, setDrainOpId] = React.useState<string | null>(null);

  const keys = React.useRef<KeptKeys>({});
  // Synchronous mirror prevents duplicate drain/resume calls on rapid double-clicks.
  const busyRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isEnrolled =
    host.enrollmentStatus === undefined || host.enrollmentStatus === "enrolled";
  const canDrain =
    isEnrolled &&
    (host.status === "ready" ||
      host.status === "maintenance" ||
      host.status === "draining");
  const canResume =
    isEnrolled && (host.status === "drained" || host.status === "draining");

  const eligiblePeers = React.useMemo(
    () => peerHosts.filter((peer) => isEligiblePeerHost(peer, host)),
    [peerHosts, host],
  );
  const enabledS3Targets = React.useMemo(
    () => s3Targets.filter((target) => target.enabled),
    [s3Targets],
  );

  const hostedSitesText =
    hostedSites.length === 0
      ? dr.hostedSitesNone
      : hostedSites.length === 1
        ? dr.hostedSitesOne
        : format(dr.hostedSitesCount, { count: hostedSites.length });

  function openDrainDialog() {
    setDrainError(null);
    setTargetHostId("");
    setBackupTargetId("");
    setDrainOpen(true);
  }

  function openResumeDialog() {
    setResumeError(null);
    setResumeOpen(true);
  }

  async function handleConfirmDrain(ev: React.FormEvent) {
    ev.preventDefault();
    if (busyRef.current || !canDrain) return;
    setDrainError(null);
    setNotice(null);

    const cleanTarget = targetHostId.trim();
    const cleanBackup = backupTargetId.trim();
    const candidate = {
      ...(cleanTarget ? { targetHostId: cleanTarget } : {}),
      ...(cleanBackup ? { backupTargetId: cleanBackup } : {}),
    };
    const parsed = DrainHostInputSchema.safeParse(candidate);
    if (!parsed.success) {
      setDrainError(makeClientAdminError(dr.drainFailedNotice));
      return;
    }

    const sentBody = JSON.stringify(parsed.data);
    const slot = `host:drain:${host.id}`;
    busyRef.current = true;
    setBusy("drain");
    try {
      const res = await fetch(
        `/api/admin/hosts/${encodeURIComponent(host.id)}/drain`,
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
        | { data?: HostDrainAcceptedDto }
        | null;
      if (!mountedRef.current) return;
      if (!res.ok || !json?.data?.operationId) {
        setDrainError(resolveAdminApiError(m, json));
        return;
      }

      setDrainOpId(json.data.operationId);
      setDrainOpen(false);
      setNotice({ tone: "ok", text: dr.drainStartedNotice });
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setDrainError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleConfirmResume() {
    if (busyRef.current || !canResume) return;
    setResumeError(null);
    setNotice(null);

    const sentBody = "{}";
    const slot = `host:resume:${host.id}`;
    busyRef.current = true;
    setBusy("resume");
    try {
      const res = await fetch(
        `/api/admin/hosts/${encodeURIComponent(host.id)}/resume`,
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

      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setResumeError(resolveAdminApiError(m, json));
        return;
      }

      setResumeOpen(false);
      setNotice({ tone: "ok", text: dr.resumedNotice });
      router.refresh();
    } catch {
      if (mountedRef.current) {
        setResumeError(makeClientAdminError(m.errors.generic));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  const targetSelectId = `${baseId}-drain-target-host`;
  const backupSelectId = `${baseId}-drain-backup-target`;

  return (
    <div className="space-y-4">
      <Panel
        title={dr.title}
        description={dr.description}
        actions={
          canDrain || canResume ? (
            <>
              {canDrain ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={openDrainDialog}
                >
                  <DrainIcon aria-hidden="true" />
                  {dr.drainButton}
                </Button>
              ) : null}
              {canResume ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={openResumeDialog}
                >
                  <ResumeIcon aria-hidden="true" />
                  {dr.resumeButton}
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      >
        {notice ? (
          <div className="border-b px-5 py-3">
            <Alert
              variant={notice.tone}
              role={notice.tone === "down" ? "alert" : "status"}
            >
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        <Facts
          items={[
            {
              label: dr.hostedSitesLabel,
              value: (
                <span className="font-mono tabular-nums">
                  {hostedSites.length}
                </span>
              ),
              context: hostedSitesText,
            },
          ]}
        />

        {host.status === "drained" ? (
          <div className="border-t px-5 py-4">
            <Alert variant="idle" role="status">
              <AlertDescription>{dr.drainedNotice}</AlertDescription>
            </Alert>
          </div>
        ) : host.status === "draining" ? (
          <div className="border-t px-5 py-4">
            <Alert variant="warn" role="status">
              <AlertDescription>{dr.drainingNotice}</AlertDescription>
            </Alert>
          </div>
        ) : !canDrain ? (
          <p className="border-t px-5 py-3 text-caption text-muted">
            {dr.notDrainableHint}
          </p>
        ) : null}
      </Panel>

      {drainOpId ? (
        <OperationTimeline
          pollUrl={`/api/bff/hosts/${encodeURIComponent(host.id)}/operations/${encodeURIComponent(drainOpId)}`}
          operationId={drainOpId}
          title={dr.progressTitle}
          onDismiss={() => setDrainOpId(null)}
        />
      ) : null}

      <Dialog
        open={drainOpen}
        onOpenChange={(next) => {
          if (!next && busy === "drain") return;
          if (!next) setDrainError(null);
          setDrainOpen(next);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{format(dr.dialogTitle, { name: host.name })}</DialogTitle>
            <DialogDescription>{dr.dialogDescription}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleConfirmDrain} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor={targetSelectId}>{dr.targetHostLabel}</Label>
              <NativeSelect
                id={targetSelectId}
                value={targetHostId}
                disabled={busy !== null}
                aria-invalid={hasFieldError(drainError, "targetHostId") || undefined}
                onChange={(ev) => {
                  setTargetHostId(ev.target.value);
                  setDrainError(null);
                }}
              >
                <option value="">{dr.targetHostAuto}</option>
                {eligiblePeers.map((peer) => (
                  <option key={peer.id} value={peer.id}>
                    {formatPeerHostLabel(peer, m)}
                  </option>
                ))}
              </NativeSelect>
              <p className="text-caption text-muted">{dr.targetHostHint}</p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={backupSelectId}>{dr.backupTargetLabel}</Label>
              <NativeSelect
                id={backupSelectId}
                value={backupTargetId}
                disabled={busy !== null}
                aria-invalid={
                  hasFieldError(drainError, "backupTargetId") || undefined
                }
                onChange={(ev) => {
                  setBackupTargetId(ev.target.value);
                  setDrainError(null);
                }}
              >
                <option value="">{dr.backupTargetAuto}</option>
                {enabledS3Targets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.name}
                  </option>
                ))}
              </NativeSelect>
              <p className="text-caption text-muted">{dr.backupTargetHint}</p>
            </div>

            <AdminApiErrorAlert error={drainError} />

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => {
                  setDrainError(null);
                  setDrainOpen(false);
                }}
              >
                {dr.cancel}
              </Button>
              <Button type="submit" disabled={busy !== null}>
                {busy === "drain" ? dr.startingDrain : dr.confirmDrain}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={resumeOpen}
        onOpenChange={(next) => {
          if (!next && busy === "resume") return;
          if (!next) setResumeError(null);
          setResumeOpen(next);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{format(dr.resumeTitle, { name: host.name })}</DialogTitle>
            <DialogDescription>{dr.resumeDescription}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <AdminApiErrorAlert error={resumeError} />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null}
              onClick={() => {
                setResumeError(null);
                setResumeOpen(false);
              }}
            >
              {dr.cancel}
            </Button>
            <Button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleConfirmResume()}
            >
              {busy === "resume" ? dr.resuming : dr.confirmResume}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
