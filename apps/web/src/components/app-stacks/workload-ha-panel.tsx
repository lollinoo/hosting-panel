"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import * as React from "react";
import { useRouter } from "next/navigation";
import { HA_TIERS, ConfigureWorkloadHaRequestSchema, type HaTier, type WorkloadReplicaDto, type WorkloadReplicaStatus } from "@hosting-panel/contracts";
import { AlertTriangle } from "lucide-react";
import { LoadError } from "@/components/shared/load-error";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Drawer } from "@/components/ui/drawer";
import { Facts, type Fact } from "@/components/ui/facts";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/states";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ToggleSwitch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

const ConfigureIcon = ACTION_ICON.settings;

export const REPLICA_STATUS_TONE: Readonly<Record<WorkloadReplicaStatus, Tone>> = {
  running: "ok",
  degraded: "warn",
  fenced: "down",
  stopped: "idle",
  provisioning: "busy",
};

export interface WorkloadHaNodePoolOption {
  id: string;
  name: string;
}

export interface WorkloadHaBackupTargetOption {
  id: string;
  name?: string;
  kind?: string;
  faultDomainId?: string | null;
}

export interface WorkloadHaPanelProps {
  orgId: string;
  stackId: string;
  csrfToken: string;
  initialHaTier?: HaTier;
  initialDesiredReplicas?: number;
  initialFencingEpoch?: number;
  initialNodePoolId?: string | null;
  initialReplicas: WorkloadReplicaDto[];
  nodePools?: readonly WorkloadHaNodePoolOption[];
  backupTargets?: readonly WorkloadHaBackupTargetOption[];
  usesLocalPosixStorage?: boolean;
  canUpdate?: boolean;
  readFailed?: boolean;
}

type ApiErrorEnvelope = {
  error?: {
    code?: string;
    details?: Array<{ field?: string; reason?: string }>;
  };
} | null;

function resolveHaErrorText(m: Messages, payload: unknown): string {
  const err = (payload as ApiErrorEnvelope)?.error;
  const code = refusalCode(err?.code, err?.details?.[0]?.reason);
  return code ? errorMessage(m, code) : m.errors.generic;
}

function highestEpoch(replicas: readonly WorkloadReplicaDto[], fallback?: number): number {
  const maxFromReplicas = replicas.reduce((acc, r) => (r.fencingEpoch > acc ? r.fencingEpoch : acc), 1);
  return fallback !== undefined && fallback >= 1 ? Math.max(fallback, maxFromReplicas) : maxFromReplicas;
}

/**
 * Displays workload high-availability tier, fencing epoch, active replicas table,
 * and a right-side Drawer to configure HA settings.
 */
export function WorkloadHaPanel({
  orgId,
  stackId,
  csrfToken,
  initialHaTier,
  initialDesiredReplicas,
  initialFencingEpoch,
  initialNodePoolId = null,
  initialReplicas,
  nodePools = [],
  backupTargets = [],
  usesLocalPosixStorage = false,
  canUpdate = true,
  readFailed = false,
}: WorkloadHaPanelProps) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const router = useRouter();
  const t = m.apps.ha;
  const baseId = React.useId();

  const resolvedInitialTier: HaTier = initialHaTier ?? (initialReplicas.length >= 2 ? "active-active" : "single");
  const resolvedInitialDesired = initialDesiredReplicas ?? Math.max(1, initialReplicas.length);
  const resolvedInitialEpoch = highestEpoch(initialReplicas, initialFencingEpoch);

  const [haTier, setHaTier] = React.useState<HaTier>(resolvedInitialTier);
  const [desiredReplicas, setDesiredReplicas] = React.useState<number>(resolvedInitialDesired);
  const [fencingEpoch, setFencingEpoch] = React.useState<number>(resolvedInitialEpoch);
  const [nodePoolId, setNodePoolId] = React.useState<string | null>(initialNodePoolId);
  const [replicas, setReplicas] = React.useState<WorkloadReplicaDto[]>(initialReplicas);

  React.useEffect(() => {
    setHaTier(initialHaTier ?? (initialReplicas.length >= 2 ? "active-active" : "single"));
    setDesiredReplicas(initialDesiredReplicas ?? Math.max(1, initialReplicas.length));
    setFencingEpoch(highestEpoch(initialReplicas, initialFencingEpoch));
    setNodePoolId(initialNodePoolId);
    setReplicas(initialReplicas);
  }, [initialHaTier, initialDesiredReplicas, initialFencingEpoch, initialNodePoolId, initialReplicas]);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [draftTier, setDraftTier] = React.useState<HaTier>(resolvedInitialTier);
  const [draftReplicas, setDraftReplicas] = React.useState<string>(String(resolvedInitialDesired));
  const [draftNodePoolId, setDraftNodePoolId] = React.useState<string>(initialNodePoolId ?? nodePools[0]?.id ?? "");
  const [draftBackupTargetId, setDraftBackupTargetId] = React.useState<string>("");
  const [draftDistinctDomains, setDraftDistinctDomains] = React.useState<boolean>(resolvedInitialTier === "active-active");
  const [busy, setBusy] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ tone: "ok" | "down"; text: string } | null>(null);

  const keys = React.useRef<KeptKeys>({});
  const endpoint = `${visitPath}/api/bff/orgs/${encodeURIComponent(orgId)}/app-stacks/${encodeURIComponent(stackId)}/ha`;

  function openDrawer() {
    setFormError(null);
    setDraftTier(haTier);
    setDraftReplicas(String(desiredReplicas));
    setDraftNodePoolId(nodePoolId ?? nodePools[0]?.id ?? "");
    setDraftBackupTargetId("");
    setDraftDistinctDomains(haTier === "active-active");
    setDrawerOpen(true);
  }

  function closeDrawer() {
    if (busy) return;
    setDrawerOpen(false);
    setFormError(null);
  }

  function handleTierChange(nextTier: HaTier) {
    setDraftTier(nextTier);
    if (nextTier === "single" || nextTier === "warm-failover") {
      setDraftReplicas("1");
      setDraftDistinctDomains(false);
    } else if (Number(draftReplicas) < 2 || !Number.isFinite(Number(draftReplicas))) {
      setDraftReplicas("2");
      setDraftDistinctDomains(true);
    }
  }

  async function handleSave(ev: React.FormEvent) {
    ev.preventDefault();
    setFormError(null);
    setNotice(null);

    const parsedReplicas = Number(draftReplicas);
    if (!Number.isInteger(parsedReplicas) || parsedReplicas < 1 || parsedReplicas > 32) {
      setFormError(t.replicasInvalid);
      return;
    }
    if ((draftTier === "single" || draftTier === "warm-failover") && parsedReplicas !== 1) {
      setFormError(t.singleReplicasError);
      return;
    }
    if (draftTier === "active-active" && parsedReplicas < 2) {
      setFormError(t.activeActiveReplicasError);
      return;
    }

    const cleanPool = draftNodePoolId.trim();
    if (!cleanPool) {
      setFormError(t.nodePoolRequired);
      return;
    }

    const cleanBackup = draftBackupTargetId.trim();
    const candidate = {
      haTier: draftTier,
      desiredReplicas: parsedReplicas,
      nodePoolId: cleanPool,
      usesLocalPosixStorage,
      ...(cleanBackup ? { backupTargetId: cleanBackup } : {}),
      requireDistinctFaultDomains: draftDistinctDomains,
    };

    const validated = ConfigureWorkloadHaRequestSchema.safeParse(candidate);
    if (!validated.success) {
      setFormError(m.errors.VALIDATION_ERROR);
      return;
    }

    const sentBody = JSON.stringify(validated.data);
    const slot = `stack:ha:${stackId}`;
    setBusy(true);
    try {
      const res = await fetch(endpoint, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, slot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, slot, res.status);

      const json = (await res.json().catch(() => null)) as
        | {
            data?: {
              haTier?: HaTier;
              desiredReplicas?: number;
              fencingEpoch?: number;
              nodePoolId?: string | null;
              replicas?: WorkloadReplicaDto[];
            };
          }
        | ApiErrorEnvelope;

      if (!res.ok) {
        setFormError(resolveHaErrorText(m, json));
        return;
      }

      const payload = json && "data" in json ? json.data : undefined;
      const nextTier = payload?.haTier ?? validated.data.haTier;
      const nextDesired = payload?.desiredReplicas ?? validated.data.desiredReplicas;
      const nextPool = payload?.nodePoolId !== undefined ? payload.nodePoolId : validated.data.nodePoolId;
      setHaTier(nextTier);
      setDesiredReplicas(nextDesired);
      setNodePoolId(nextPool);
      if (payload?.fencingEpoch !== undefined) {
        setFencingEpoch(payload.fencingEpoch);
      }
      if (Array.isArray(payload?.replicas)) {
        setReplicas(payload.replicas);
        setFencingEpoch(highestEpoch(payload.replicas, payload.fencingEpoch));
      }

      setDrawerOpen(false);
      setNotice({
        tone: "ok",
        text: format(t.savedNotice, { tier: t.tiers[nextTier], replicas: nextDesired }),
      });
      router.refresh();
    } catch {
      setFormError(m.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  const nodePoolDisplay = React.useMemo(() => {
    if (!nodePoolId) return t.unassigned;
    const match = nodePools.find((p) => p.id === nodePoolId);
    return match ? match.name : nodePoolId;
  }, [nodePoolId, nodePools, t.unassigned]);

  const facts: Fact[] = [
    {
      label: t.tierLabel,
      value: <Tag>{t.tiers[haTier]}</Tag>,
    },
    {
      label: t.desiredReplicasLabel,
      value: <span className="font-mono tabular-nums">{desiredReplicas}</span>,
    },
    {
      label: t.fencingEpochLabel,
      value: <span className="font-mono tabular-nums">{fencingEpoch}</span>,
    },
    ...(nodePoolId
      ? [
          {
            label: t.nodePoolLabel,
            value: <span className="font-mono text-body font-normal">{nodePoolDisplay}</span>,
          },
        ]
      : []),
  ];

  const tierSelectId = `${baseId}-tier`;
  const replicasInputId = `${baseId}-replicas`;
  const replicasHintId = `${baseId}-replicas-hint`;
  const poolInputId = `${baseId}-pool`;
  const backupInputId = `${baseId}-backup`;
  const distinctId = `${baseId}-distinct`;

  return (
    <>
      <Panel
        title={m.apps.detail.section.ha}
        description={t.description}
        actions={
          canUpdate && !readFailed ? (
            <Button type="button" variant="outline" onClick={openDrawer}>
              <ConfigureIcon aria-hidden="true" />
              {t.configure}
            </Button>
          ) : undefined
        }
      >
        {readFailed ? (
          <div className="p-5">
            <LoadError m={m} />
          </div>
        ) : (
          <div>
            {notice ? (
              <div className="border-b px-5 py-3">
                <Alert variant={notice.tone} role={notice.tone === "down" ? "alert" : "status"}>
                  <AlertDescription>{notice.text}</AlertDescription>
                </Alert>
              </div>
            ) : null}

            <Facts items={facts} />

            <div className="border-t">
              {replicas.length === 0 ? (
                <div className="p-5">
                  <EmptyState title={t.emptyTitle} body={t.emptyBody} />
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t.colReplica}</TableHead>
                      <TableHead className={FROM_SM}>{t.colFaultDomain}</TableHead>
                      <TableHead className={FROM_MD}>{t.colRole}</TableHead>
                      <TableHead className={`${FROM_MD} text-right tabular-nums`}>{t.colEpoch}</TableHead>
                      <TableHead>{t.colStatus}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {replicas.map((replica) => (
                      <TableRow key={replica.id}>
                        <TableCell>
                          <div className="min-w-0">
                            <div className="font-mono font-medium tabular-nums text-foreground">
                              {`#${replica.replicaIndex}`}
                            </div>
                            <div className="truncate font-mono text-caption text-muted">
                              {replica.hostname ?? replica.hostId}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className={FROM_SM}>
                          {replica.faultDomainId ? (
                            <span className="font-mono text-caption text-foreground">{replica.faultDomainId}</span>
                          ) : (
                            <span className="text-muted">{t.unassigned}</span>
                          )}
                        </TableCell>
                        <TableCell className={FROM_MD}>
                          <Tag>{t.roles[replica.role]}</Tag>
                        </TableCell>
                        <TableCell className={`${FROM_MD} text-right font-mono tabular-nums`}>
                          {replica.fencingEpoch}
                        </TableCell>
                        <TableCell>
                          <StatusPill tone={REPLICA_STATUS_TONE[replica.status]}>
                            {t.statuses[replica.status]}
                          </StatusPill>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        )}
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(open) => {
          if (!open) closeDrawer();
          else setDrawerOpen(true);
        }}
        title={t.drawerTitle}
        description={t.drawerDescription}
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={tierSelectId}>{t.tierFieldLabel}</Label>
            <NativeSelect
              id={tierSelectId}
              value={draftTier}
              onChange={(ev) => handleTierChange(ev.target.value as HaTier)}
              disabled={busy}
            >
              {HA_TIERS.map((tier) => (
                <option key={tier} value={tier}>
                  {t.tiers[tier]}
                </option>
              ))}
            </NativeSelect>
          </div>

          {draftTier === "active-active" ? (
            <Alert variant="warn" role="status">
              <AlertTriangle aria-hidden="true" className="size-4" />
              <AlertTitle>{t.activeActiveGuideTitle}</AlertTitle>
              <AlertDescription>{t.activeActiveGuideBody}</AlertDescription>
            </Alert>
          ) : draftTier === "warm-failover" ? (
            <Alert variant="warn" role="status">
              <AlertTriangle aria-hidden="true" className="size-4" />
              <AlertTitle>{t.warmFailoverGuideTitle}</AlertTitle>
              <AlertDescription>{t.warmFailoverGuideBody}</AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor={replicasInputId}>{t.replicasFieldLabel}</Label>
            <Input
              id={replicasInputId}
              type="number"
              min={draftTier === "active-active" ? 2 : 1}
              max={draftTier === "active-active" ? 32 : 1}
              value={draftReplicas}
              onChange={(ev) => setDraftReplicas(ev.target.value)}
              aria-describedby={replicasHintId}
              className="font-mono tabular-nums"
              disabled={busy}
            />
            <p id={replicasHintId} className="text-caption text-muted">
              {t.replicasHint}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={poolInputId}>{t.nodePoolFieldLabel}</Label>
            {nodePools.length > 0 ? (
              <NativeSelect
                id={poolInputId}
                value={draftNodePoolId}
                onChange={(ev) => setDraftNodePoolId(ev.target.value)}
                disabled={busy}
              >
                {nodePools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id={poolInputId}
                value={draftNodePoolId}
                onChange={(ev) => setDraftNodePoolId(ev.target.value)}
                placeholder={t.nodePoolPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy}
              />
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={backupInputId}>{t.backupTargetFieldLabel}</Label>
            {backupTargets.length > 0 ? (
              <NativeSelect
                id={backupInputId}
                value={draftBackupTargetId}
                onChange={(ev) => setDraftBackupTargetId(ev.target.value)}
                disabled={busy}
              >
                <option value="">{t.backupTargetNone}</option>
                {backupTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.name ? `${target.name}${target.faultDomainId ? ` (${target.faultDomainId})` : ""}` : target.id}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id={backupInputId}
                value={draftBackupTargetId}
                onChange={(ev) => setDraftBackupTargetId(ev.target.value)}
                placeholder={t.backupTargetPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy}
              />
            )}
          </div>

          <ToggleSwitch
            id={distinctId}
            checked={draftDistinctDomains}
            onChange={setDraftDistinctDomains}
            label={t.distinctDomainsLabel}
            description={t.distinctDomainsHint}
            disabled={busy}
          />

          {formError ? (
            <Alert variant="down" role="alert">
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={busy} onClick={closeDrawer}>
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? t.saving : t.saveSubmit}
            </Button>
          </div>
        </form>
      </Drawer>
    </>
  );
}
