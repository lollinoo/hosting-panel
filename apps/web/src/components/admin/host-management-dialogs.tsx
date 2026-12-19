"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  NODE_NETWORK_EXPOSURES,
  NODE_ROLES,
  isPrivateOrCgnatIpv4,
  isPublicRoutableIpv4,
  type ClusterDto,
  type DeleteHostResultDto,
  type FaultDomainDto,
  type HostDto,
  type NodeNetworkExposure,
  type NodePoolDto,
  type NodeRole,
} from "@hosting-panel/contracts";
import {
  AdminApiErrorAlert,
  makeClientAdminError,
} from "@/components/admin/admin-api-error-alert";
import { HostDrainPanel } from "@/components/admin/host-drain-panel";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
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
import { forgetRowActionsOpener, returnFocusToRowActions } from "@/components/ui/row-actions";
import { StatusPill, type Tone } from "@/components/ui/status-pill";
import { ChipToggle, ToggleSwitch } from "@/components/ui/switch";
import { Toolbar } from "@/components/ui/toolbar";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { nodeRoleLabel } from "@/lib/host-status";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";

const EditIcon = ACTION_ICON.edit;
const DeleteIcon = ACTION_ICON.delete;
const CopyIcon = ACTION_ICON.copy;
const ClearIcon = ACTION_ICON.clear;
const BackIcon = ACTION_ICON.back;

function joinDescribedBy(...ids: Array<string | false | undefined>): string | undefined {
  const value = ids.filter((id): id is string => typeof id === "string" && id.length > 0).join(" ");
  return value.length > 0 ? value : undefined;
}

function deriveTopologyState(
  host: HostDto | null,
  clusters: readonly ClusterDto[],
  faultDomains: readonly FaultDomainDto[],
) {
  const clusterId = host?.clusterId ?? clusters[0]?.id ?? "";
  const clusterFds = faultDomains.filter((fd) => fd.clusterId === clusterId);
  const faultDomainId =
    host?.faultDomainId && clusterFds.some((fd) => fd.id === host.faultDomainId)
      ? host.faultDomainId
      : (clusterFds[0]?.id ?? host?.faultDomainId ?? "");
  const nodeRoles: NodeRole[] =
    host?.nodeRoles && host.nodeRoles.length > 0 ? [...host.nodeRoles] : ["worker"];
  const networkExposure: NodeNetworkExposure =
    host?.networkExposure ??
    (host && isPrivateOrCgnatIpv4(host.ipv4Address) ? "nat-outbound" : "public-direct");
  const privateIpv4 = host?.privateIpv4 ?? "";
  const publicIpv4 =
    host?.publicIpv4 ??
    (host && networkExposure !== "nat-outbound" && isPublicRoutableIpv4(host.ipv4Address)
      ? host.ipv4Address
      : "");
  const wireguardEndpoint = host?.wireguardEndpoint ?? "";
  return {
    clusterId,
    faultDomainId,
    nodeRoles,
    networkExposure,
    privateIpv4,
    publicIpv4,
    wireguardEndpoint,
  };
}

export interface HostTopologyDrawerProps {
  host: HostDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  csrfToken: string;
  clusters: readonly ClusterDto[];
  faultDomains: readonly FaultDomainDto[];
  onSaved?: (updated: HostDto) => void;
}

/**
 * Slide-over drawer for editing a registered server's cluster placement, fault domain,
 * operational roles, NAT network exposure, IPv4 addresses, and WireGuard endpoint override.
 */
export function HostTopologyDrawer({
  host,
  open,
  onOpenChange,
  csrfToken,
  clusters,
  faultDomains,
  onSaved,
}: HostTopologyDrawerProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.hosts;
  const ha = t.hostActions;

  const [clusterId, setClusterId] = React.useState(
    () => deriveTopologyState(host, clusters, faultDomains).clusterId,
  );
  const [faultDomainId, setFaultDomainId] = React.useState(
    () => deriveTopologyState(host, clusters, faultDomains).faultDomainId,
  );
  const [nodeRoles, setNodeRoles] = React.useState<NodeRole[]>(
    () => deriveTopologyState(host, clusters, faultDomains).nodeRoles,
  );
  const [networkExposure, setNetworkExposure] = React.useState<NodeNetworkExposure>(
    () => deriveTopologyState(host, clusters, faultDomains).networkExposure,
  );
  const [privateIpv4, setPrivateIpv4] = React.useState(
    () => deriveTopologyState(host, clusters, faultDomains).privateIpv4,
  );
  const [publicIpv4, setPublicIpv4] = React.useState(
    () => deriveTopologyState(host, clusters, faultDomains).publicIpv4,
  );
  const [wireguardEndpoint, setWireguardEndpoint] = React.useState(
    () => deriveTopologyState(host, clusters, faultDomains).wireguardEndpoint,
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<ResolvedAdminApiError | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const keys = React.useRef<KeptKeys>({});

  const hostRef = React.useRef(host);
  hostRef.current = host;
  const clustersRef = React.useRef(clusters);
  clustersRef.current = clusters;
  const faultDomainsRef = React.useRef(faultDomains);
  faultDomainsRef.current = faultDomains;
  const wasOpenRef = React.useRef(open);
  const lastHostIdRef = React.useRef<string | null>(host?.id ?? null);
  const hostId = host?.id ?? null;

  React.useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const hostChanged = open && hostId !== lastHostIdRef.current;
    wasOpenRef.current = open;
    lastHostIdRef.current = hostId;
    if (!open || !hostRef.current || (!justOpened && !hostChanged)) return;

    const next = deriveTopologyState(
      hostRef.current,
      clustersRef.current,
      faultDomainsRef.current,
    );
    setClusterId(next.clusterId);
    setFaultDomainId(next.faultDomainId);
    setNodeRoles(next.nodeRoles);
    setNetworkExposure(next.networkExposure);
    setPrivateIpv4(next.privateIpv4);
    setPublicIpv4(next.publicIpv4);
    setWireguardEndpoint(next.wireguardEndpoint);
    setError(null);
    setFieldErrors({});
  }, [open, hostId]);

  const filteredFaultDomains = React.useMemo(
    () => faultDomains.filter((fd) => fd.clusterId === clusterId),
    [faultDomains, clusterId],
  );

  const isLocalControlPlane = host?.transportMode === "local-uds";
  const isNatOutbound = networkExposure === "nat-outbound";
  const isNatMode = networkExposure === "nat-outbound" || networkExposure === "nat-port-forwarded";
  const showPublicIpv4 =
    networkExposure === "public-direct" || networkExposure === "nat-port-forwarded";
  const showWgEndpoint = !isNatOutbound;
  const natEdgeConflict = isNatOutbound && nodeRoles.includes("edge");

  function clearFieldError(field: string) {
    setError(null);
    setFieldErrors((prev) => {
      if (!Object.hasOwn(prev, field)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function handleClusterChange(nextClusterId: string) {
    setClusterId(nextClusterId);
    const matching = faultDomains.filter((fd) => fd.clusterId === nextClusterId);
    setFaultDomainId(matching[0]?.id ?? "");
    clearFieldError("clusterId");
    clearFieldError("faultDomainId");
  }

  function handleExposureChange(nextExposure: NodeNetworkExposure) {
    setNetworkExposure(nextExposure);
    clearFieldError("networkExposure");
    clearFieldError("publicIpv4");
    clearFieldError("privateIpv4");
    clearFieldError("wireguardEndpoint");
    clearFieldError("nodeRoles");
  }

  function toggleRole(role: NodeRole) {
    if (isLocalControlPlane && role === "control-plane") return;
    if (isNatOutbound && role === "edge" && !nodeRoles.includes("edge")) return;
    setNodeRoles((prev) =>
      prev.includes(role) ? prev.filter((item) => item !== role) : [...prev, role],
    );
    clearFieldError("nodeRoles");
  }

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy || !host) return;
    setError(null);
    setFieldErrors({});

    if (nodeRoles.length === 0) {
      const nextErrors = { nodeRoles: ha.rolesRequired };
      setFieldErrors(nextErrors);
      setError(makeClientAdminError(ha.rolesRequired, nextErrors));
      return;
    }

    if (isLocalControlPlane && !nodeRoles.includes("control-plane")) {
      const nextErrors = { nodeRoles: ha.controlPlaneRoleHint };
      setFieldErrors(nextErrors);
      setError(makeClientAdminError(t.errors.control_plane_role_required, nextErrors));
      return;
    }

    if (natEdgeConflict) {
      const nextErrors = { nodeRoles: ha.natEdgeGuardHint };
      setFieldErrors(nextErrors);
      setError(makeClientAdminError(t.errors.nat_node_cannot_be_public_edge, nextErrors));
      return;
    }

    const cleanPrivate = privateIpv4.trim();
    const cleanPublic = publicIpv4.trim();
    const cleanEndpoint = wireguardEndpoint.trim();

    if (networkExposure === "nat-port-forwarded" && cleanPublic === "") {
      const nextErrors = { publicIpv4: t.errors.public_ipv4_required };
      setFieldErrors(nextErrors);
      setError(makeClientAdminError(t.errors.public_ipv4_required, nextErrors));
      return;
    }

    const payload: Record<string, unknown> = {
      ...(clusterId ? { clusterId } : {}),
      ...(faultDomainId ? { faultDomainId } : {}),
      nodeRoles,
      networkExposure,
      ...(isNatMode ? { privateIpv4: cleanPrivate !== "" ? cleanPrivate : null } : {}),
      publicIpv4: showPublicIpv4 ? (cleanPublic !== "" ? cleanPublic : null) : null,
      wireguardEndpoint: showWgEndpoint ? (cleanEndpoint !== "" ? cleanEndpoint : null) : null,
    };
    const sentBody = JSON.stringify(payload);
    const keySlot = `host:topology:${host.id}`;

    setBusy(true);
    try {
      const res = await fetch(`/api/admin/hosts/${encodeURIComponent(host.id)}/topology`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, keySlot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: HostDto } | null;
      if (!res.ok || !json?.data) {
        const resolved = resolveAdminApiError(m, json);
        setError(resolved);
        setFieldErrors({ ...resolved.fieldErrors });
        return;
      }

      onSaved?.(json.data);
      onOpenChange(false);
      router.refresh();
    } catch {
      setError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open={open && host !== null}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title={ha.topologyTitle}
      description={ha.topologyDesc}
      className="max-w-xl"
    >
      {host ? (
        <form id="host-topology-form" onSubmit={handleSubmit} className="space-y-5" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="host-topology-cluster">{ha.clusterLabel}</Label>
            <NativeSelect
              id="host-topology-cluster"
              value={clusterId}
              aria-invalid={
                Boolean(fieldErrors.clusterId) || hasFieldError(error, "clusterId") || undefined
              }
              aria-describedby={fieldErrors.clusterId ? "host-topology-cluster-error" : undefined}
              onChange={(ev) => handleClusterChange(ev.target.value)}
              disabled={busy || clusters.length === 0}
            >
              {clusters.length === 0 ? (
                <option value="">{t.notAssigned}</option>
              ) : (
                clusters.map((cluster) => (
                  <option key={cluster.id} value={cluster.id}>
                    {cluster.name} ({cluster.wireguardCidr})
                  </option>
                ))
              )}
            </NativeSelect>
            {fieldErrors.clusterId ? (
              <p id="host-topology-cluster-error" className="text-caption text-down">
                {fieldErrors.clusterId}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="host-topology-fd">{ha.faultDomainLabel}</Label>
            <NativeSelect
              id="host-topology-fd"
              value={faultDomainId}
              aria-invalid={
                Boolean(fieldErrors.faultDomainId) ||
                hasFieldError(error, "faultDomainId") ||
                undefined
              }
              aria-describedby={fieldErrors.faultDomainId ? "host-topology-fd-error" : undefined}
              onChange={(ev) => {
                setFaultDomainId(ev.target.value);
                clearFieldError("faultDomainId");
              }}
              disabled={busy || filteredFaultDomains.length === 0}
            >
              {filteredFaultDomains.length === 0 ? (
                <option value="">{t.notAssigned}</option>
              ) : (
                filteredFaultDomains.map((fd) => (
                  <option key={fd.id} value={fd.id}>
                    {fd.name} ({fd.providerLabel})
                  </option>
                ))
              )}
            </NativeSelect>
            {fieldErrors.faultDomainId ? (
              <p id="host-topology-fd-error" className="text-caption text-down">
                {fieldErrors.faultDomainId}
              </p>
            ) : null}
          </div>

          <fieldset
            className="space-y-2"
            aria-describedby={fieldErrors.nodeRoles ? "host-topology-roles-error" : undefined}
          >
            <legend className="text-label font-medium text-text-2">{ha.rolesLabel}</legend>
            <div className="flex flex-wrap gap-2">
              {NODE_ROLES.map((role) => {
                const selected = nodeRoles.includes(role);
                const roleDisabled =
                  busy ||
                  (isLocalControlPlane && role === "control-plane") ||
                  (isNatOutbound && role === "edge" && !selected);
                return (
                  <ChipToggle
                    key={role}
                    selected={selected}
                    disabled={roleDisabled}
                    onToggle={() => toggleRole(role)}
                  >
                    {nodeRoleLabel(t, role)}
                  </ChipToggle>
                );
              })}
            </div>
            {isLocalControlPlane ? (
              <p className="text-caption text-muted">{ha.controlPlaneRoleHint}</p>
            ) : null}
            {natEdgeConflict ? (
              <Alert variant="warn" role="status">
                <AlertDescription>{ha.natEdgeGuardHint}</AlertDescription>
              </Alert>
            ) : isNatOutbound ? (
              <p className="text-caption text-muted">{ha.natEdgeGuardHint}</p>
            ) : null}
            {fieldErrors.nodeRoles ? (
              <p id="host-topology-roles-error" className="text-caption text-down">
                {fieldErrors.nodeRoles}
              </p>
            ) : null}
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor="host-topology-exposure">{ha.networkExposureLabel}</Label>
            <NativeSelect
              id="host-topology-exposure"
              value={networkExposure}
              aria-invalid={
                Boolean(fieldErrors.networkExposure) ||
                hasFieldError(error, "networkExposure") ||
                undefined
              }
              aria-describedby={joinDescribedBy(
                "host-topology-exposure-desc",
                fieldErrors.networkExposure ? "host-topology-exposure-error" : undefined,
              )}
              onChange={(ev) => handleExposureChange(ev.target.value as NodeNetworkExposure)}
              disabled={busy}
            >
              {NODE_NETWORK_EXPOSURES.map((exposure) => (
                <option key={exposure} value={exposure}>
                  {t.networkExposures[exposure]}
                </option>
              ))}
            </NativeSelect>
            <p id="host-topology-exposure-desc" className="text-caption text-muted">
              {t.networkExposureDescs[networkExposure]}
            </p>
            {fieldErrors.networkExposure ? (
              <p id="host-topology-exposure-error" className="text-caption text-down">
                {fieldErrors.networkExposure}
              </p>
            ) : null}
          </div>

          {isNatMode ? (
            <div className="space-y-1.5">
              <Label htmlFor="host-topology-private-ip">{ha.privateIpv4Label}</Label>
              <Input
                id="host-topology-private-ip"
                value={privateIpv4}
                aria-invalid={
                  Boolean(fieldErrors.privateIpv4) ||
                  hasFieldError(error, "privateIpv4") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "host-topology-private-ip-hint",
                  fieldErrors.privateIpv4 ? "host-topology-private-ip-error" : undefined,
                )}
                onChange={(ev) => {
                  setPrivateIpv4(ev.target.value);
                  clearFieldError("privateIpv4");
                }}
                className="font-mono"
                disabled={busy}
              />
              <p id="host-topology-private-ip-hint" className="text-caption text-muted">
                {ha.privateIpv4Hint}
              </p>
              {fieldErrors.privateIpv4 ? (
                <p id="host-topology-private-ip-error" className="text-caption text-down">
                  {fieldErrors.privateIpv4}
                </p>
              ) : null}
            </div>
          ) : null}

          {showPublicIpv4 ? (
            <div className="space-y-1.5">
              <Label htmlFor="host-topology-public-ip">{ha.publicIpv4Label}</Label>
              <Input
                id="host-topology-public-ip"
                value={publicIpv4}
                placeholder={ha.publicIpv4Placeholder}
                aria-invalid={
                  Boolean(fieldErrors.publicIpv4) ||
                  hasFieldError(error, "publicIpv4") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "host-topology-public-ip-hint",
                  fieldErrors.publicIpv4 ? "host-topology-public-ip-error" : undefined,
                )}
                onChange={(ev) => {
                  setPublicIpv4(ev.target.value);
                  clearFieldError("publicIpv4");
                }}
                className="font-mono"
                disabled={busy}
              />
              <p id="host-topology-public-ip-hint" className="text-caption text-muted">
                {ha.publicIpv4Hint}
              </p>
              {fieldErrors.publicIpv4 ? (
                <p id="host-topology-public-ip-error" className="text-caption text-down">
                  {fieldErrors.publicIpv4}
                </p>
              ) : null}
            </div>
          ) : null}

          {showWgEndpoint ? (
            <div className="space-y-1.5">
              <Label htmlFor="host-topology-wg-endpoint">{ha.wgEndpointLabel}</Label>
              <Input
                id="host-topology-wg-endpoint"
                value={wireguardEndpoint}
                placeholder={ha.wgEndpointPlaceholder}
                aria-invalid={
                  Boolean(fieldErrors.wireguardEndpoint) ||
                  hasFieldError(error, "wireguardEndpoint") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "host-topology-wg-endpoint-hint",
                  fieldErrors.wireguardEndpoint ? "host-topology-wg-endpoint-error" : undefined,
                )}
                onChange={(ev) => {
                  setWireguardEndpoint(ev.target.value);
                  clearFieldError("wireguardEndpoint");
                }}
                className="font-mono"
                disabled={busy}
              />
              <p id="host-topology-wg-endpoint-hint" className="text-caption text-muted">
                {ha.wgEndpointHint}
              </p>
              {fieldErrors.wireguardEndpoint ? (
                <p id="host-topology-wg-endpoint-error" className="text-caption text-down">
                  {fieldErrors.wireguardEndpoint}
                </p>
              ) : null}
            </div>
          ) : null}

          <AdminApiErrorAlert error={error} />

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy || natEdgeConflict}>
              {busy ? ha.saving : ha.saveSubmit}
            </Button>
          </div>
        </form>
      ) : null}
    </Drawer>
  );
}

function deriveInitialPoolSelection(
  host: HostDto | null,
  pools: readonly NodePoolDto[],
): string {
  if (!host?.clusterId) return "";
  const compatible = pools.filter(
    (pool) => pool.status === "active" && pool.clusterId === host.clusterId,
  );
  if (host.nodePoolId && compatible.some((pool) => pool.id === host.nodePoolId)) {
    return host.nodePoolId;
  }
  return compatible[0]?.id ?? "";
}

export interface AssignHostToPoolDialogProps {
  host: HostDto | null;
  pools: readonly NodePoolDto[];
  clusters: readonly ClusterDto[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  csrfToken: string;
  onAssigned?: () => void;
}

/**
 * Modal dialog for assigning a registered server to an active node pool in the same cluster,
 * disabling pools from other clusters upfront and surfacing readiness or policy errors clearly.
 */
export function AssignHostToPoolDialog({
  host,
  pools,
  clusters,
  open,
  onOpenChange,
  csrfToken,
  onAssigned,
}: AssignHostToPoolDialogProps) {
  const m = useMessages();
  const t = m.admin.hosts;
  const ha = t.hostActions;
  const p = t.pools;

  const [selectedPoolId, setSelectedPoolId] = React.useState<string>(() =>
    deriveInitialPoolSelection(host, pools),
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<ResolvedAdminApiError | null>(null);
  const keys = React.useRef<KeptKeys>({});

  const hostRef = React.useRef(host);
  hostRef.current = host;
  const poolsRef = React.useRef(pools);
  poolsRef.current = pools;
  const wasOpenRef = React.useRef(open);
  const lastHostIdRef = React.useRef<string | null>(host?.id ?? null);
  const hostId = host?.id ?? null;

  React.useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const hostChanged = open && hostId !== lastHostIdRef.current;
    wasOpenRef.current = open;
    lastHostIdRef.current = hostId;
    if (!open || !hostRef.current || (!justOpened && !hostChanged)) return;

    setSelectedPoolId(deriveInitialPoolSelection(hostRef.current, poolsRef.current));
    setError(null);
  }, [open, hostId]);

  const clusterNameMap = React.useMemo(
    () => new Map(clusters.map((cluster) => [cluster.id, cluster.name])),
    [clusters],
  );

  const hasCluster = Boolean(host?.clusterId);
  const activePools = React.useMemo(
    () => pools.filter((pool) => pool.status === "active"),
    [pools],
  );
  const compatiblePools = React.useMemo(
    () =>
      hasCluster
        ? activePools.filter((pool) => pool.clusterId === host?.clusterId)
        : [],
    [activePools, hasCluster, host?.clusterId],
  );
  const incompatiblePools = React.useMemo(
    () =>
      hasCluster
        ? activePools.filter((pool) => pool.clusterId !== host?.clusterId)
        : activePools,
    [activePools, hasCluster, host?.clusterId],
  );

  const noEligiblePools = !hasCluster || compatiblePools.length === 0;
  const selectDisabled = busy || noEligiblePools;
  const poolFieldError = error?.fieldErrors.poolId ?? error?.fieldErrors.hostId;

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy || !host || !hasCluster) return;
    setError(null);

    if (!selectedPoolId || !compatiblePools.some((pool) => pool.id === selectedPoolId)) {
      setError(makeClientAdminError(t.errors.cluster_mismatch, "poolId"));
      return;
    }

    const sentBody = JSON.stringify({ hostId: host.id });
    const keySlot = `host:assign-pool:${host.id}:${selectedPoolId}`;

    setBusy(true);
    try {
      const res = await fetch(`/api/admin/node-pools/${encodeURIComponent(selectedPoolId)}/nodes`, {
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
        setError(resolveAdminApiError(m, json));
        return;
      }

      onOpenChange(false);
      onAssigned?.();
    } catch {
      setError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open && host !== null}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        <DialogHeader>
          <DialogTitle>{format(ha.assignPoolTitle, { name: host?.name ?? "" })}</DialogTitle>
          <DialogDescription>{ha.assignPoolDescription}</DialogDescription>
        </DialogHeader>

        <form id="host-assign-pool-form" onSubmit={handleSubmit} className="space-y-4" noValidate>
          {!hasCluster ? (
            <Alert variant="warn" role="status">
              <AlertDescription>{ha.assignPoolNoCluster}</AlertDescription>
            </Alert>
          ) : compatiblePools.length === 0 ? (
            <Alert variant="idle" role="status">
              <AlertDescription>{ha.assignPoolNoCompatible}</AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="host-assign-pool-select">{ha.assignPoolLabel}</Label>
            <NativeSelect
              id="host-assign-pool-select"
              value={noEligiblePools ? "" : selectedPoolId}
              aria-invalid={hasFieldError(error, "poolId", "hostId") || undefined}
              aria-describedby={poolFieldError ? "host-assign-pool-error" : undefined}
              disabled={selectDisabled}
              onChange={(ev) => {
                setSelectedPoolId(ev.target.value);
                setError(null);
              }}
            >
              {noEligiblePools ? (
                <option value="" disabled>
                  {ha.assignPoolPlaceholder}
                </option>
              ) : null}
              {compatiblePools.length > 0 ? (
                incompatiblePools.length > 0 ? (
                  <optgroup label={p.compatibleHostsHeading}>
                    {compatiblePools.map((pool) => (
                      <option key={pool.id} value={pool.id}>
                        {pool.name} ({p.policies[pool.isolationPolicy]})
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  compatiblePools.map((pool) => (
                    <option key={pool.id} value={pool.id}>
                      {pool.name} ({p.policies[pool.isolationPolicy]})
                    </option>
                  ))
                )
              ) : null}
              {incompatiblePools.length > 0 ? (
                <optgroup label={ha.assignPoolIncompatibleHint}>
                  {incompatiblePools.map((pool) => {
                    const clusterLabel = clusterNameMap.get(pool.clusterId) ?? pool.clusterId;
                    return (
                      <option key={pool.id} value={pool.id} disabled>
                        {format(p.clusterLabelInline, { name: pool.name, cluster: clusterLabel })}
                      </option>
                    );
                  })}
                </optgroup>
              ) : null}
            </NativeSelect>
            {poolFieldError ? (
              <p id="host-assign-pool-error" className="text-caption text-down">
                {poolFieldError}
              </p>
            ) : null}
          </div>

          <AdminApiErrorAlert error={error} />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                onOpenChange(false);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={selectDisabled || !selectedPoolId}>
              {busy ? p.assigning : ha.assignPoolSubmit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function defaultCleanupRemote(host: HostDto | null): boolean {
  return Boolean(host && host.transportMode !== "local-uds" && host.tunnelConnected === true);
}

export interface DeleteHostDialogProps {
  host: HostDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  csrfToken: string;
  onDeleted?: (result: DeleteHostResultDto) => void;
}

/**
 * Confirmation dialog for removing a server from the control plane with optional remote
 * daemon decommission when the outbound tunnel is online, and protection for local control plane.
 * Does not call `router.refresh()` itself so callers (list vs detail page) control post-delete navigation.
 */
export function DeleteHostDialog({
  host,
  open,
  onOpenChange,
  csrfToken,
  onDeleted,
}: DeleteHostDialogProps) {
  const m = useMessages();
  const ha = m.admin.hosts.hostActions;

  const [cleanupRemote, setCleanupRemote] = React.useState<boolean>(() =>
    defaultCleanupRemote(host),
  );
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<ResolvedAdminApiError | null>(null);
  const keys = React.useRef<KeptKeys>({});

  const hostRef = React.useRef(host);
  hostRef.current = host;
  const wasOpenRef = React.useRef(open);
  const lastHostIdRef = React.useRef<string | null>(host?.id ?? null);
  const hostId = host?.id ?? null;

  React.useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const hostChanged = open && hostId !== lastHostIdRef.current;
    wasOpenRef.current = open;
    lastHostIdRef.current = hostId;
    if (!open || (!justOpened && !hostChanged)) return;

    setCleanupRemote(defaultCleanupRemote(hostRef.current));
    setError(null);
  }, [open, hostId]);

  const isLocalControlPlane = host?.transportMode === "local-uds";
  const isTunnelConnected = Boolean(host && !isLocalControlPlane && host.tunnelConnected === true);

  async function handleConfirmDelete() {
    if (busy || !host || isLocalControlPlane) return;
    setError(null);

    const effectiveCleanup = isTunnelConnected ? cleanupRemote : false;
    const sentBody = JSON.stringify({ cleanupRemote: effectiveCleanup });
    const keySlot = `host:delete:${host.id}`;

    setBusy(true);
    try {
      const res = await fetch(`/api/admin/hosts/${encodeURIComponent(host.id)}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, keySlot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: DeleteHostResultDto } | null;
      if (!res.ok || !json?.data) {
        setError(resolveAdminApiError(m, json));
        return;
      }

      forgetRowActionsOpener();
      onDeleted?.(json.data);
      onOpenChange(false);
    } catch {
      setError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open && host !== null}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
        <DialogHeader>
          <DialogTitle>{format(ha.deleteTitle, { name: host?.name ?? "" })}</DialogTitle>
          <DialogDescription>{ha.deleteBody}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {isLocalControlPlane ? (
            <Alert variant="warn" role="status">
              <AlertDescription>{ha.deleteControlPlaneHint}</AlertDescription>
            </Alert>
          ) : isTunnelConnected ? (
            <div className="rounded-md border border-border bg-surface-2 p-4">
              <ToggleSwitch
                id="delete-host-cleanup-remote"
                checked={cleanupRemote}
                onChange={setCleanupRemote}
                disabled={busy}
                label={ha.cleanupRemoteLabel}
                description={ha.cleanupRemoteHint}
              />
            </div>
          ) : (
            <Alert variant="warn" role="status">
              <AlertDescription>{ha.offlineCleanupNote}</AlertDescription>
            </Alert>
          )}

          <AdminApiErrorAlert error={error} />
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setError(null);
              onOpenChange(false);
            }}
          >
            {m.common.cancel}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy || isLocalControlPlane || !host}
            onClick={handleConfirmDelete}
          >
            {busy ? ha.deleting : ha.deleteConfirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function cleanupStatusTone(status: DeleteHostResultDto["remoteCleanupStatus"]): Tone {
  switch (status) {
    case "scheduled":
      return "ok";
    case "failed":
    case "skipped_offline":
      return "warn";
    default:
      return "idle";
  }
}

export interface ManualCleanupNoticeProps {
  result: DeleteHostResultDto;
  onDismiss: () => void;
}

/**
 * Post-deletion notice presenting the remote decommission status and a copyable root cleanup
 * command for the decommissioned server, following DESIGN.md Toolbar & Copy feedback rules.
 */
export function ManualCleanupNotice({ result, onDismiss }: ManualCleanupNoticeProps) {
  const m = useMessages();
  const ha = m.admin.hosts.hostActions;
  const [copyState, setCopyState] = React.useState<"idle" | "copied" | "failed">("idle");

  React.useEffect(() => {
    setCopyState("idle");
  }, [result.hostId, result.manualCleanupCommand]);

  const statusTone = cleanupStatusTone(result.remoteCleanupStatus);
  const statusLabel = ha.remoteCleanupStatuses[result.remoteCleanupStatus];
  const alertVariant = result.remoteCleanupStatus === "failed" ? "warn" : "ok";

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(result.manualCleanupCommand);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  return (
    <Alert variant={alertVariant} role="status">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <AlertTitle className="mb-0">{ha.manualCleanupTitle}</AlertTitle>
        <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
      </div>
      <AlertDescription className="mt-2 space-y-3">
        <p>{ha.manualCleanupHint}</p>
        {result.remoteCleanupMessage ? (
          <p className="text-caption text-foreground">{result.remoteCleanupMessage}</p>
        ) : null}
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface p-3 font-mono text-caption text-foreground">
          {result.manualCleanupCommand}
        </pre>
        <Toolbar>
          <Button type="button" variant="outline" onClick={handleCopy}>
            <CopyIcon aria-hidden />
            {ha.copyCommand}
          </Button>
          <Button type="button" variant="ghost" onClick={onDismiss}>
            <ClearIcon aria-hidden />
            {ha.dismiss}
          </Button>
          <span
            role="status"
            className={
              copyState === "failed" ? "text-caption text-down" : "text-caption text-muted"
            }
          >
            {copyState === "copied"
              ? ha.copied
              : copyState === "failed"
                ? ha.copyUnavailable
                : null}
          </span>
        </Toolbar>
      </AlertDescription>
    </Alert>
  );
}

export interface HostDetailManagementControlsProps {
  host: HostDto;
  csrfToken: string;
  clusters: readonly ClusterDto[];
  faultDomains: readonly FaultDomainDto[];
  hostedSites?: readonly { id: string; name: string; status: string }[];
  peerHosts?: readonly HostDto[];
  s3Targets?: readonly { id: string; name: string; enabled: boolean }[];
}

/**
 * Host detail page management panels: topology/network editing trigger, drain & evacuation
 * controls, and server lifecycle danger zone with local Control Plane protection and
 * post-deletion cleanup notice.
 */
export function HostDetailManagementControls({
  host,
  csrfToken,
  clusters,
  faultDomains,
  hostedSites = [],
  peerHosts = [],
  s3Targets = [],
}: HostDetailManagementControlsProps) {
  const m = useMessages();
  const t = m.admin.hosts;
  const ha = t.hostActions;
  const d = m.admin.host;

  const [currentHost, setCurrentHost] = React.useState<HostDto>(host);
  React.useEffect(() => {
    setCurrentHost(host);
  }, [host]);

  const [topologyOpen, setTopologyOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [savedNotice, setSavedNotice] = React.useState(false);
  const [wasDeleted, setWasDeleted] = React.useState(false);
  const [deletedResult, setDeletedResult] = React.useState<DeleteHostResultDto | null>(null);

  const isLocalControlPlane = currentHost.transportMode === "local-uds";

  if (wasDeleted) {
    return (
      <div className="space-y-4">
        {deletedResult ? (
          <ManualCleanupNotice
            key={deletedResult.hostId}
            result={deletedResult}
            onDismiss={() => setDeletedResult(null)}
          />
        ) : (
          <Alert variant="ok" role="status">
            <AlertDescription>{ha.deletedNotice}</AlertDescription>
          </Alert>
        )}
        <div>
          <Link href="/admin/hosts" className={buttonVariants({ variant: "outline" })}>
            <BackIcon aria-hidden />
            {t.listTitle}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Panel
        title={d.networkTitle}
        description={d.networkHint}
        actions={
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setSavedNotice(false);
              setTopologyOpen(true);
            }}
          >
            <EditIcon aria-hidden />
            {d.editTopologyButton}
          </Button>
        }
      >
        {savedNotice ? (
          <div className="p-5">
            <Alert variant="ok" role="status">
              <AlertDescription>{ha.savedNotice}</AlertDescription>
            </Alert>
          </div>
        ) : null}
      </Panel>

      <HostDrainPanel
        host={currentHost}
        hostedSites={hostedSites}
        peerHosts={peerHosts}
        s3Targets={s3Targets}
        csrfToken={csrfToken}
        m={m}
      />

      <Panel
        title={d.dangerTitle}
        description={d.dangerHint}
        className="border-down/30"
        actions={
          <Button
            type="button"
            variant="destructive"
            disabled={isLocalControlPlane}
            onClick={() => setDeleteOpen(true)}
          >
            <DeleteIcon aria-hidden />
            {d.removeNodeButton}
          </Button>
        }
      >
        {isLocalControlPlane ? (
          <div className="p-5">
            <Alert variant="idle" role="status">
              <AlertDescription>{d.dangerControlPlaneNote}</AlertDescription>
            </Alert>
          </div>
        ) : null}
      </Panel>

      <HostTopologyDrawer
        host={currentHost}
        open={topologyOpen}
        onOpenChange={setTopologyOpen}
        csrfToken={csrfToken}
        clusters={clusters}
        faultDomains={faultDomains}
        onSaved={(updated) => {
          setCurrentHost(updated);
          setSavedNotice(true);
        }}
      />

      <DeleteHostDialog
        host={currentHost}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        csrfToken={csrfToken}
        onDeleted={(result) => {
          setWasDeleted(true);
          setDeletedResult(result);
        }}
      />
    </div>
  );
}
