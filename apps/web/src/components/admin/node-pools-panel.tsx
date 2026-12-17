"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  POOL_ISOLATION_POLICIES,
  SHARED_READINESS_GATE_KEYS,
  type ClusterDto,
  type HostDto,
  type NodePoolDto,
  type PoolIsolationPolicy,
  type SharedReadinessGateKey,
} from "@hosting-panel/contracts";
import { AlertTriangle } from "lucide-react";
import { LoadError } from "@/components/shared/load-error";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import {
  RowActions,
  RowActionsItem,
  returnFocusToRowActions,
} from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import { ToggleSwitch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorMessage, format, type Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { refusalCode } from "@/lib/csrf-stale";
import { poolIsolationLabel, poolStatusView } from "@/lib/host-status";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const BASE = "/api/admin/node-pools";
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
const POOL_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const AddIcon = ACTION_ICON.add;
const AssignIcon = ACTION_ICON.move;

export function slugifyNodePoolName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

type ApiErrorEnvelope = {
  error?: {
    code?: string;
    message?: string;
    failedGates?: unknown;
    details?: Array<{ field?: string; reason?: string; message?: string }>;
  };
} | null;

export interface SharedModeGatedFeedback {
  code: string;
  failedGates: SharedReadinessGateKey[];
  gateMessages: Partial<Record<SharedReadinessGateKey, string>>;
  detailMessage?: string;
}

export function extractGatedFeedback(payload: unknown): SharedModeGatedFeedback | null {
  const err = (payload as ApiErrorEnvelope)?.error;
  if (!err || err.code !== "SHARED_MODE_GATED") return null;

  const found = new Set<SharedReadinessGateKey>();
  const gateMessages: Partial<Record<SharedReadinessGateKey, string>> = {};
  const isGateKey = (candidate: unknown): candidate is SharedReadinessGateKey =>
    typeof candidate === "string" && (SHARED_READINESS_GATE_KEYS as readonly string[]).includes(candidate);

  if (Array.isArray(err.failedGates)) {
    for (const gate of err.failedGates) {
      if (isGateKey(gate)) found.add(gate);
    }
  }
  if (Array.isArray(err.details)) {
    for (const detail of err.details) {
      if (isGateKey(detail.field)) {
        found.add(detail.field);
        if (typeof detail.message === "string" && detail.message.trim().length > 0) {
          gateMessages[detail.field] = detail.message.trim();
        }
      }
      if (isGateKey(detail.reason)) found.add(detail.reason);
      if (typeof detail.message === "string") {
        for (const key of SHARED_READINESS_GATE_KEYS) {
          if (detail.message.includes(key)) found.add(key);
        }
      }
    }
  }
  if (typeof err.message === "string") {
    for (const key of SHARED_READINESS_GATE_KEYS) {
      if (err.message.includes(key)) found.add(key);
    }
  }

  const ordered = SHARED_READINESS_GATE_KEYS.filter((k) => found.has(k));
  return {
    code: err.code,
    failedGates: ordered,
    gateMessages,
    detailMessage: typeof err.message === "string" && err.message.trim().length > 0 ? err.message : undefined,
  };
}

export function resolvePoolErrorText(m: Messages, payload: unknown): string {
  const err = (payload as ApiErrorEnvelope)?.error;
  const code = refusalCode(err?.code, err?.details?.[0]?.reason);
  return code ? errorMessage(m, code) : m.errors.generic;
}

export interface NodePoolsPanelProps {
  csrfToken: string;
  initialPools: NodePoolDto[];
  initialClusters: ClusterDto[];
  hosts: HostDto[];
  poolsReadFailed?: boolean;
  clustersReadFailed?: boolean;
}

export function NodePoolsPanel({
  csrfToken,
  initialPools,
  initialClusters,
  hosts,
  poolsReadFailed = false,
  clustersReadFailed = false,
}: NodePoolsPanelProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.hosts;
  const p = t.pools;
  const gatesText = m.admin.host.sharedReadiness.gates;

  const [pools, setPools] = React.useState<NodePoolDto[]>(initialPools);
  React.useEffect(() => {
    setPools(initialPools);
  }, [initialPools]);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const [clusterId, setClusterId] = React.useState<string>(initialClusters[0]?.id ?? "");
  const [name, setName] = React.useState("");
  const [slug, setSlug] = React.useState("");
  const [slugEdited, setSlugEdited] = React.useState(false);
  const [isolationPolicy, setIsolationPolicy] = React.useState<PoolIsolationPolicy>("dedicated");
  const [allowCustomCompose, setAllowCustomCompose] = React.useState(false);
  const [dedicatedOrganizationId, setDedicatedOrganizationId] = React.useState("");

  const [busy, setBusy] = React.useState<"create" | "assign" | null>(null);
  const [createError, setCreateError] = React.useState<string | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "down"; text: string } | null>(null);

  const [assignOpen, setAssignOpen] = React.useState(false);
  const [assignPoolId, setAssignPoolId] = React.useState<string>("");
  const [assignHostId, setAssignHostId] = React.useState<string>(hosts[0]?.id ?? "");
  const [assignError, setAssignError] = React.useState<string | null>(null);
  const [assignGated, setAssignGated] = React.useState<SharedModeGatedFeedback | null>(null);

  const keys = React.useRef<KeptKeys>({});

  const activePools = React.useMemo(() => pools.filter((pool) => pool.status === "active"), [pools]);
  const hasRowActions = hosts.length > 0 && activePools.length > 0;

  function openCreateDrawer() {
    setCreateError(null);
    setName("");
    setSlug("");
    setSlugEdited(false);
    setIsolationPolicy("dedicated");
    setAllowCustomCompose(false);
    setDedicatedOrganizationId("");
    setClusterId((prev) => prev || initialClusters[0]?.id || "");
    setDrawerOpen(true);
  }

  function closeCreateDrawer() {
    setDrawerOpen(false);
    setCreateError(null);
  }

  function handleNameChange(next: string) {
    setName(next);
    if (!slugEdited) {
      setSlug(slugifyNodePoolName(next));
    }
  }

  function handlePolicyChange(nextPolicy: PoolIsolationPolicy) {
    setIsolationPolicy(nextPolicy);
    if (nextPolicy === "shared") {
      // Shared pools strictly prohibit custom Compose definitions.
      setAllowCustomCompose(false);
      setDedicatedOrganizationId("");
    }
  }

  function openAssignDialog(pool?: NodePoolDto) {
    setAssignError(null);
    setAssignGated(null);
    setAssignPoolId(pool?.id ?? activePools[0]?.id ?? pools[0]?.id ?? "");
    setAssignHostId((prev) => prev || hosts[0]?.id || "");
    setAssignOpen(true);
  }

  async function handleCreatePool(ev: React.FormEvent) {
    ev.preventDefault();
    setCreateError(null);
    setListNotice(null);

    if (!clusterId) {
      setCreateError(p.noClusters);
      return;
    }
    const cleanName = name.trim();
    const cleanSlug = slug.trim();
    if (!cleanName || !cleanSlug) {
      setCreateError(p.nameRequired);
      return;
    }
    if (!POOL_SLUG_PATTERN.test(cleanSlug)) {
      setCreateError(p.slugInvalid);
      return;
    }

    const cleanOrg = isolationPolicy === "dedicated" ? dedicatedOrganizationId.trim() : "";
    const payload = {
      clusterId,
      name: cleanName,
      slug: cleanSlug,
      isolationPolicy,
      allowCustomCompose: isolationPolicy === "shared" ? false : allowCustomCompose,
      ...(cleanOrg ? { dedicatedOrganizationId: cleanOrg } : {}),
    };
    const sentBody = JSON.stringify(payload);

    setBusy("create");
    try {
      const res = await fetch(BASE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, "pool:create", sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, "pool:create", res.status);

      const json = (await res.json().catch(() => null)) as { data?: NodePoolDto } | ApiErrorEnvelope;
      if (!res.ok || !(json && "data" in json && json.data)) {
        setCreateError(resolvePoolErrorText(m, json));
        return;
      }

      const created = json.data;
      setPools((prev) => [...prev, created]);
      setDrawerOpen(false);
      setListNotice({ tone: "ok", text: p.createdNotice });
      router.refresh();
    } catch {
      setCreateError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  async function handleAssignHost(ev: React.FormEvent) {
    ev.preventDefault();
    setAssignError(null);
    setAssignGated(null);
    setListNotice(null);

    if (!assignPoolId || !assignHostId) {
      setAssignError(p.assignRequired);
      return;
    }

    const sentBody = JSON.stringify({ hostId: assignHostId });
    const keySlot = `pool:assign:${assignPoolId}`;

    setBusy("assign");
    try {
      const res = await fetch(`${BASE}/${encodeURIComponent(assignPoolId)}/nodes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, keySlot, res.status);

      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const gated = extractGatedFeedback(json);
        if (gated) {
          setAssignGated(gated);
        } else {
          setAssignError(resolvePoolErrorText(m, json));
        }
        return;
      }

      const selectedHost = hosts.find((h) => h.id === assignHostId) ?? null;
      const previousPoolId = selectedHost?.nodePoolId ?? null;
      const updatedHost =
        json && typeof json === "object" && "data" in json
          ? (json as { data?: HostDto }).data
          : undefined;
      const wasSharedReady = Boolean(
        selectedHost &&
          selectedHost.status === "ready" &&
          selectedHost.enrollmentStatus !== "revoked" &&
          selectedHost.sharedReadiness?.ready === true,
      );
      const effectiveHost = updatedHost ?? selectedHost;
      const isSharedReadyAfter = Boolean(
        effectiveHost &&
          effectiveHost.status === "ready" &&
          effectiveHost.enrollmentStatus !== "revoked" &&
          effectiveHost.sharedReadiness?.ready === true,
      );

      if (previousPoolId !== assignPoolId) {
        setPools((prev) =>
          prev.map((item) => {
            if (previousPoolId && item.id === previousPoolId) {
              return {
                ...item,
                nodeCount: Math.max(0, (item.nodeCount ?? 0) - 1),
                sharedReadyNodeCount: wasSharedReady
                  ? Math.max(0, (item.sharedReadyNodeCount ?? 0) - 1)
                  : (item.sharedReadyNodeCount ?? 0),
              };
            }
            if (item.id === assignPoolId) {
              return {
                ...item,
                nodeCount: (item.nodeCount ?? 0) + 1,
                sharedReadyNodeCount:
                  isSharedReadyAfter || item.isolationPolicy === "shared"
                    ? (item.sharedReadyNodeCount ?? 0) + 1
                    : (item.sharedReadyNodeCount ?? 0),
              };
            }
            return item;
          }),
        );
      }
      setAssignOpen(false);
      setListNotice({ tone: "ok", text: p.assignedNotice });
      router.refresh();
    } catch {
      setAssignError(m.errors.generic);
    } finally {
      setBusy(null);
    }
  }

  const statusWords = { statuses: p.statuses, unknown: t.unknown };
  const policyWords = { policies: p.policies, unknown: t.unknown };

  return (
    <>
      <Panel
        title={p.title}
        description={p.hint}
        actions={
          <>
            {hasRowActions ? (
              <Button type="button" variant="outline" onClick={() => openAssignDialog()}>
                <AssignIcon aria-hidden />
                {p.assignHost}
              </Button>
            ) : null}
            <Button type="button" onClick={openCreateDrawer}>
              <AddIcon aria-hidden />
              {p.createPool}
            </Button>
          </>
        }
      >
        {listNotice ? (
          <div className="border-b px-5 py-3">
            <Alert variant={listNotice.tone === "down" ? "down" : "ok"} role={listNotice.tone === "down" ? "alert" : "status"}>
              <AlertDescription>{listNotice.text}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {poolsReadFailed ? (
          <div className="p-4">
            <LoadError m={m} />
          </div>
        ) : pools.length === 0 ? (
          <div className="p-4">
            <EmptyState title={p.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{p.colName}</TableHead>
                <TableHead className={FROM_SM}>{p.colPolicy}</TableHead>
                <TableHead className={FROM_MD}>{p.colCompose}</TableHead>
                <TableHead className={`${FROM_SM} text-right tabular-nums`}>{p.colNodes}</TableHead>
                <TableHead>{p.colStatus}</TableHead>
                {hasRowActions ? (
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{t.colActions}</span>
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {pools.map((pool) => {
                const status = poolStatusView(statusWords, pool.status);
                const nodeCount = pool.nodeCount ?? 0;
                const readyCount = pool.sharedReadyNodeCount ?? 0;
                const canAssign = hosts.length > 0 && pool.status === "active";

                return (
                  <TableRow key={pool.id}>
                    <TableCell>
                      <div className="font-medium text-foreground">{pool.name}</div>
                      <div className="font-mono text-caption text-muted">{pool.slug}</div>
                      {pool.dedicatedOrganizationId ? (
                        <div className="font-mono text-caption text-muted">{pool.dedicatedOrganizationId}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className={FROM_SM}>
                      <Tag>{poolIsolationLabel(policyWords, pool.isolationPolicy)}</Tag>
                    </TableCell>
                    <TableCell className={FROM_MD}>
                      <span className={pool.allowCustomCompose ? "text-foreground" : "text-muted"}>
                        {pool.allowCustomCompose ? p.composeAllowed : p.catalogOnly}
                      </span>
                    </TableCell>
                    <TableCell className={`${FROM_SM} text-right tabular-nums`}>
                      <div className="font-medium text-foreground">
                        {format(nodeCount === 1 ? p.nodesOne : p.nodesMany, { n: nodeCount })}
                      </div>
                      <div className="text-caption text-muted">
                        {format(readyCount === 1 ? p.readyOne : p.readyMany, { n: readyCount })}
                      </div>
                    </TableCell>
                    <TableCell>
                      <StatusPill tone={status.tone}>{status.label}</StatusPill>
                    </TableCell>
                    {hasRowActions ? (
                      <TableCell className="w-12 text-right">
                        {canAssign ? (
                          <RowActions label={format(p.actionsFor, { name: pool.name })}>
                            <RowActionsItem
                              icon={AssignIcon}
                              disabled={busy !== null}
                              onSelect={() => openAssignDialog(pool)}
                            >
                              {p.assignHost}
                            </RowActionsItem>
                          </RowActions>
                        ) : null}
                      </TableCell>
                    ) : null}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Drawer
        open={drawerOpen}
        onOpenChange={(next) => {
          if (!next) closeCreateDrawer();
          else setDrawerOpen(true);
        }}
        title={p.drawerTitle}
        description={p.drawerDesc}
        className="max-w-xl"
      >
        <form id="node-pool-create-form" onSubmit={handleCreatePool} className="space-y-5" noValidate>
          {clustersReadFailed ? <LoadError m={m} /> : null}

          {!clustersReadFailed && initialClusters.length === 0 ? (
            <Alert variant="warn" role="status">
              <AlertDescription>{p.noClusters}</AlertDescription>
            </Alert>
          ) : initialClusters.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor="node-pool-cluster">{p.clusterLabel}</Label>
              <NativeSelect
                id="node-pool-cluster"
                value={clusterId}
                onChange={(ev) => setClusterId(ev.target.value)}
                disabled={busy !== null}
              >
                {initialClusters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.wireguardCidr})
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="node-pool-name">{p.nameLabel}</Label>
            <Input
              id="node-pool-name"
              value={name}
              onChange={(ev) => handleNameChange(ev.target.value)}
              placeholder={p.namePlaceholder}
              maxLength={120}
              disabled={busy !== null}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="node-pool-slug">{p.slugLabel}</Label>
            <Input
              id="node-pool-slug"
              aria-describedby="node-pool-slug-hint"
              value={slug}
              onChange={(ev) => {
                setSlugEdited(true);
                setSlug(ev.target.value);
              }}
              className="font-mono"
              maxLength={64}
              disabled={busy !== null}
            />
            <p id="node-pool-slug-hint" className="text-caption text-muted">
              {p.slugHint}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="node-pool-policy">{p.policyLabel}</Label>
            <NativeSelect
              id="node-pool-policy"
              value={isolationPolicy}
              onChange={(ev) => handlePolicyChange(ev.target.value as PoolIsolationPolicy)}
              disabled={busy !== null}
            >
              {POOL_ISOLATION_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {p.policies[policy]}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-3 rounded-md border border-border bg-surface-2 p-4">
            <ToggleSwitch
              id="node-pool-custom-compose"
              checked={isolationPolicy === "shared" ? false : allowCustomCompose}
              disabled={busy !== null || isolationPolicy === "shared"}
              ariaDescribedBy={
                isolationPolicy === "shared" ? "node-pool-shared-catalog-notice" : undefined
              }
              onChange={(next) => {
                if (isolationPolicy !== "shared") setAllowCustomCompose(next);
              }}
              label={p.customComposeLabel}
              description={p.customComposeHint}
            />
            {isolationPolicy === "shared" ? (
              <Alert id="node-pool-shared-catalog-notice" variant="idle" role="status">
                <AlertDescription>{p.sharedCatalogOnlyNotice}</AlertDescription>
              </Alert>
            ) : null}
          </div>

          {isolationPolicy === "dedicated" ? (
            <div className="space-y-1.5">
              <Label htmlFor="node-pool-dedicated-org">{p.dedicatedOrgLabel}</Label>
              <Input
                id="node-pool-dedicated-org"
                aria-describedby="node-pool-dedicated-org-hint"
                value={dedicatedOrganizationId}
                onChange={(ev) => setDedicatedOrganizationId(ev.target.value)}
                placeholder={p.dedicatedOrgPlaceholder}
                className="font-mono"
                maxLength={128}
                disabled={busy !== null}
              />
              <p id="node-pool-dedicated-org-hint" className="text-caption text-muted">
                {p.dedicatedOrgHint}
              </p>
            </div>
          ) : null}

          {createError ? (
            <Alert variant="down" role="alert">
              <AlertDescription>{createError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="outline" disabled={busy !== null} onClick={closeCreateDrawer}>
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy !== null || initialClusters.length === 0}>
              {busy === "create" ? p.creating : p.createSubmit}
            </Button>
          </div>
        </form>
      </Drawer>

      <Dialog
        open={assignOpen}
        onOpenChange={(open) => {
          if (!open && busy !== "assign") {
            setAssignOpen(false);
            setAssignError(null);
            setAssignGated(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>{p.assignTitle}</DialogTitle>
            <DialogDescription>{p.assignDesc}</DialogDescription>
          </DialogHeader>

          <form id="node-pool-assign-form" onSubmit={handleAssignHost} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="node-pool-assign-pool">{p.assignPoolLabel}</Label>
              <NativeSelect
                id="node-pool-assign-pool"
                value={assignPoolId}
                onChange={(ev) => {
                  setAssignPoolId(ev.target.value);
                  setAssignGated(null);
                  setAssignError(null);
                }}
                disabled={busy === "assign"}
              >
                {activePools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name} ({p.policies[pool.isolationPolicy]})
                  </option>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="node-pool-assign-host">{p.assignHostLabel}</Label>
              <NativeSelect
                id="node-pool-assign-host"
                value={assignHostId}
                onChange={(ev) => {
                  setAssignHostId(ev.target.value);
                  setAssignGated(null);
                  setAssignError(null);
                }}
                disabled={busy === "assign"}
              >
                {hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name} ({host.hostname})
                  </option>
                ))}
              </NativeSelect>
            </div>

            {assignGated ? (
              <Alert variant="warn" role="alert">
                <AlertTriangle aria-hidden className="size-4" />
                <AlertTitle>{format(p.gatedTitle, { code: assignGated.code })}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>{p.gatedSummary}</p>
                  {assignGated.failedGates.length > 0 ? (
                    <div>
                      <p className="font-medium">{p.gatedFailingGates}</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4">
                        {assignGated.failedGates.map((gateKey) => (
                          <li key={gateKey}>
                            <span className="font-medium">{gatesText[gateKey].label}</span>
                            {assignGated.gateMessages[gateKey] ? (
                              <span>{` — ${assignGated.gateMessages[gateKey]}`}</span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : assignGated.detailMessage ? (
                    <p>{assignGated.detailMessage}</p>
                  ) : null}
                  <p className="text-caption">{p.gatedRemediation}</p>
                </AlertDescription>
              </Alert>
            ) : null}

            {assignError ? (
              <Alert variant="down" role="alert">
                <AlertDescription>{assignError}</AlertDescription>
              </Alert>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy === "assign"}
                onClick={() => {
                  setAssignOpen(false);
                  setAssignError(null);
                  setAssignGated(null);
                }}
              >
                {m.common.cancel}
              </Button>
              <Button type="submit" disabled={busy === "assign" || activePools.length === 0 || hosts.length === 0}>
                {busy === "assign" ? p.assigning : p.assignSubmit}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
