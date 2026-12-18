"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  isValidWireguardIpv4Cidr,
  type ClusterDto,
  type FaultDomainDto,
  type HostDto,
  type NodePoolDto,
} from "@hosting-panel/contracts";
import {
  AdminApiErrorAlert,
  makeClientAdminError,
} from "@/components/admin/admin-api-error-alert";
import { LoadError } from "@/components/shared/load-error";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
  RowActionsSeparator,
  forgetRowActionsOpener,
  returnFocusToRowActions,
} from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Toolbar } from "@/components/ui/toolbar";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import {
  hasFieldError,
  resolveAdminApiError,
  type ResolvedAdminApiError,
} from "@/lib/admin-api-error";
import { keyFor, settleKey, type KeptKeys } from "@/lib/keyed-send";
import { cn } from "@/lib/utils";

const CLUSTERS_BASE = "/api/admin/nodes/clusters";
const FAULT_DOMAINS_BASE = "/api/admin/nodes/fault-domains";

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
const FROM_LG = "hidden lg:table-cell";

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const DEFAULT_WG_PORT = 51820;
const DEFAULT_WG_MTU = 1420;

const AddIcon = ACTION_ICON.add;
const EditIcon = ACTION_ICON.edit;
const DeleteIcon = ACTION_ICON.delete;

function slugifyClusterEntity(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function joinDescribedBy(...ids: Array<string | false | undefined>): string | undefined {
  const value = ids.filter((id): id is string => typeof id === "string" && id.length > 0).join(" ");
  return value.length > 0 ? value : undefined;
}

function resolveClusterNodeCount(cluster: ClusterDto, hosts: readonly HostDto[]): number {
  return cluster.nodeCount ?? hosts.filter((host) => host.clusterId === cluster.id).length;
}

export interface ClustersPanelProps {
  csrfToken: string;
  initialClusters: ClusterDto[];
  initialFaultDomains: FaultDomainDto[];
  initialPools: NodePoolDto[];
  hosts: HostDto[];
  clustersReadFailed?: boolean;
  faultDomainsReadFailed?: boolean;
  poolsReadFailed?: boolean;
}

/**
 * Manages infrastructure clusters (WireGuard mesh CIDR, UDP listen port, MTU, region, default
 * dedicated pool) and their fault domains with full CRUD drawers and blocker-aware delete dialogs.
 */
export function ClustersPanel({
  csrfToken,
  initialClusters,
  initialFaultDomains,
  initialPools,
  hosts,
  clustersReadFailed = false,
  faultDomainsReadFailed = false,
  poolsReadFailed = false,
}: ClustersPanelProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.hosts;
  const c = t.clusters;

  const [clusters, setClusters] = React.useState<ClusterDto[]>(initialClusters);
  React.useEffect(() => {
    setClusters(initialClusters);
  }, [initialClusters]);

  const [faultDomains, setFaultDomains] = React.useState<FaultDomainDto[]>(initialFaultDomains);
  React.useEffect(() => {
    setFaultDomains(initialFaultDomains);
  }, [initialFaultDomains]);

  const [busy, setBusy] = React.useState<
    "cluster-save" | "cluster-delete" | "fd-save" | "fd-delete" | null
  >(null);
  const [clusterNotice, setClusterNotice] = React.useState<{
    tone: "ok" | "down";
    text: string;
  } | null>(null);
  const [fdNotice, setFdNotice] = React.useState<{
    tone: "ok" | "down";
    text: string;
  } | null>(null);

  // Cluster drawer state
  const [clusterDrawerOpen, setClusterDrawerOpen] = React.useState(false);
  const [editingCluster, setEditingCluster] = React.useState<ClusterDto | null>(null);
  const [clusterName, setClusterName] = React.useState("");
  const [clusterSlug, setClusterSlug] = React.useState("");
  const [clusterSlugEdited, setClusterSlugEdited] = React.useState(false);
  const [clusterDescription, setClusterDescription] = React.useState("");
  const [clusterRegion, setClusterRegion] = React.useState("");
  const [clusterCidr, setClusterCidr] = React.useState("");
  const [clusterPort, setClusterPort] = React.useState(String(DEFAULT_WG_PORT));
  const [clusterMtu, setClusterMtu] = React.useState(String(DEFAULT_WG_MTU));
  const [clusterDefaultPoolId, setClusterDefaultPoolId] = React.useState("");
  const [initialClusterDefaultPoolId, setInitialClusterDefaultPoolId] = React.useState("");
  const [clusterError, setClusterError] = React.useState<ResolvedAdminApiError | null>(null);
  const [clusterFieldErrors, setClusterFieldErrors] = React.useState<Record<string, string>>({});

  // Delete cluster dialog state
  const [deletingCluster, setDeletingCluster] = React.useState<ClusterDto | null>(null);
  const [deleteClusterError, setDeleteClusterError] = React.useState<ResolvedAdminApiError | null>(
    null,
  );

  // Fault domain filter & drawer state
  const [fdFilterClusterId, setFdFilterClusterId] = React.useState("");
  const [fdDrawerOpen, setFdDrawerOpen] = React.useState(false);
  const [editingFd, setEditingFd] = React.useState<FaultDomainDto | null>(null);
  const [fdClusterId, setFdClusterId] = React.useState(initialClusters[0]?.id ?? "");
  const [fdName, setFdName] = React.useState("");
  const [fdSlug, setFdSlug] = React.useState("");
  const [fdSlugEdited, setFdSlugEdited] = React.useState(false);
  const [fdProvider, setFdProvider] = React.useState("");
  const [fdError, setFdError] = React.useState<ResolvedAdminApiError | null>(null);
  const [fdFieldErrors, setFdFieldErrors] = React.useState<Record<string, string>>({});

  // Delete fault domain dialog state
  const [deletingFd, setDeletingFd] = React.useState<FaultDomainDto | null>(null);
  const [deleteFdError, setDeleteFdError] = React.useState<ResolvedAdminApiError | null>(null);

  const keys = React.useRef<KeptKeys>({});

  const clusterMap = React.useMemo(
    () => new Map(clusters.map((cluster) => [cluster.id, cluster])),
    [clusters],
  );
  const poolMap = React.useMemo(
    () => new Map(initialPools.map((pool) => [pool.id, pool])),
    [initialPools],
  );

  const filteredFaultDomains = React.useMemo(
    () =>
      fdFilterClusterId
        ? faultDomains.filter((fd) => fd.clusterId === fdFilterClusterId)
        : faultDomains,
    [faultDomains, fdFilterClusterId],
  );

  const eligibleDefaultPools = React.useMemo(
    () =>
      editingCluster && !poolsReadFailed
        ? initialPools.filter(
            (pool) =>
              pool.clusterId === editingCluster.id &&
              pool.status === "active" &&
              pool.isolationPolicy === "dedicated",
          )
        : [],
    [editingCluster, initialPools, poolsReadFailed],
  );

  const currentPoolUnavailableOption = React.useMemo(() => {
    const currentId = editingCluster?.defaultNodePoolId;
    if (!currentId) return null;
    if (eligibleDefaultPools.some((pool) => pool.id === currentId)) return null;
    const knownPool = poolMap.get(currentId);
    return {
      id: currentId,
      label: format(c.currentPoolUnavailable, { id: knownPool?.name ?? currentId }),
    };
  }, [editingCluster, eligibleDefaultPools, poolMap, c.currentPoolUnavailable]);

  const isEditingCidrLocked =
    editingCluster !== null && resolveClusterNodeCount(editingCluster, hosts) > 0;

  function clearClusterFieldError(field: string) {
    setClusterError(null);
    setClusterFieldErrors((prev) => {
      if (!Object.hasOwn(prev, field)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function clearFdFieldError(field: string) {
    setFdError(null);
    setFdFieldErrors((prev) => {
      if (!Object.hasOwn(prev, field)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function openCreateCluster() {
    setEditingCluster(null);
    setClusterName("");
    setClusterSlug("");
    setClusterSlugEdited(false);
    setClusterDescription("");
    setClusterRegion("");
    setClusterCidr("");
    setClusterPort(String(DEFAULT_WG_PORT));
    setClusterMtu(String(DEFAULT_WG_MTU));
    setClusterDefaultPoolId("");
    setInitialClusterDefaultPoolId("");
    setClusterError(null);
    setClusterFieldErrors({});
    setClusterDrawerOpen(true);
  }

  function openEditCluster(cluster: ClusterDto) {
    const currentDefaultPool = cluster.defaultNodePoolId ?? "";
    setEditingCluster(cluster);
    setClusterName(cluster.name);
    setClusterSlug(cluster.slug);
    setClusterSlugEdited(true);
    setClusterDescription(cluster.description ?? "");
    setClusterRegion(cluster.region ?? "");
    setClusterCidr(cluster.wireguardCidr);
    setClusterPort(String(cluster.wireguardListenPort ?? DEFAULT_WG_PORT));
    setClusterMtu(String(cluster.wireguardMtu ?? DEFAULT_WG_MTU));
    setClusterDefaultPoolId(currentDefaultPool);
    setInitialClusterDefaultPoolId(currentDefaultPool);
    setClusterError(null);
    setClusterFieldErrors({});
    setClusterDrawerOpen(true);
  }

  function closeClusterDrawer() {
    if (busy === "cluster-save") return;
    setClusterDrawerOpen(false);
    setEditingCluster(null);
    setClusterError(null);
    setClusterFieldErrors({});
  }

  async function handleSaveCluster(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy !== null) return;
    setClusterError(null);
    setClusterFieldErrors({});
    setClusterNotice(null);

    const cleanName = clusterName.trim();
    const cleanSlug = clusterSlug.trim();
    const cleanDescription = clusterDescription.trim();
    const cleanRegion = clusterRegion.trim();
    const cleanCidr = clusterCidr.trim();
    const cleanPort = clusterPort.trim();
    const cleanMtu = clusterMtu.trim();

    const nextFieldErrors: Record<string, string> = {};
    if (!cleanName) {
      nextFieldErrors.name = c.nameRequired;
    }
    if (!editingCluster && !SLUG_PATTERN.test(cleanSlug)) {
      nextFieldErrors.slug = c.slugInvalid;
    }
    if (!isEditingCidrLocked && cleanCidr !== "" && !isValidWireguardIpv4Cidr(cleanCidr)) {
      nextFieldErrors.wireguardCidr = c.cidrInvalid;
    }

    let parsedPort: number | undefined;
    if (cleanPort !== "") {
      const value = Number(cleanPort);
      if (!Number.isInteger(value) || value < 1024 || value > 65535) {
        nextFieldErrors.wireguardListenPort = c.portInvalid;
      } else {
        parsedPort = value;
      }
    }

    let parsedMtu: number | undefined;
    if (cleanMtu !== "") {
      const value = Number(cleanMtu);
      if (!Number.isInteger(value) || value < 1280 || value > 1500) {
        nextFieldErrors.wireguardMtu = c.mtuInvalid;
      } else {
        parsedMtu = value;
      }
    }

    const firstErrorMessage = Object.values(nextFieldErrors)[0];
    if (firstErrorMessage) {
      setClusterFieldErrors(nextFieldErrors);
      setClusterError(makeClientAdminError(firstErrorMessage, nextFieldErrors));
      return;
    }

    const isEdit = editingCluster !== null;
    const defaultPoolChanged = clusterDefaultPoolId !== initialClusterDefaultPoolId;
    const payload = isEdit
      ? {
          name: cleanName,
          description: cleanDescription !== "" ? cleanDescription : null,
          region: cleanRegion !== "" ? cleanRegion : null,
          ...(!isEditingCidrLocked && cleanCidr !== "" ? { wireguardCidr: cleanCidr } : {}),
          ...(parsedPort !== undefined ? { wireguardListenPort: parsedPort } : {}),
          ...(parsedMtu !== undefined ? { wireguardMtu: parsedMtu } : {}),
          ...(defaultPoolChanged
            ? { defaultNodePoolId: clusterDefaultPoolId !== "" ? clusterDefaultPoolId : null }
            : {}),
        }
      : {
          name: cleanName,
          slug: cleanSlug,
          ...(cleanDescription !== "" ? { description: cleanDescription } : {}),
          ...(cleanRegion !== "" ? { region: cleanRegion } : {}),
          ...(cleanCidr !== "" ? { wireguardCidr: cleanCidr } : {}),
          ...(parsedPort !== undefined ? { wireguardListenPort: parsedPort } : {}),
          ...(parsedMtu !== undefined ? { wireguardMtu: parsedMtu } : {}),
        };

    const sentBody = JSON.stringify(payload);
    const keySlot = isEdit ? `cluster:edit:${editingCluster.id}` : "cluster:create";
    const url = isEdit
      ? `${CLUSTERS_BASE}/${encodeURIComponent(editingCluster.id)}`
      : CLUSTERS_BASE;

    setBusy("cluster-save");
    try {
      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, keySlot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: ClusterDto } | null;
      if (!res.ok || !json?.data) {
        const resolved = resolveAdminApiError(m, json);
        setClusterError(resolved);
        setClusterFieldErrors({ ...resolved.fieldErrors });
        return;
      }

      const saved = json.data;
      setClusters((prev) =>
        isEdit ? prev.map((item) => (item.id === saved.id ? saved : item)) : [...prev, saved],
      );
      setClusterDrawerOpen(false);
      setEditingCluster(null);
      setClusterNotice({ tone: "ok", text: isEdit ? c.updatedNotice : c.createdNotice });
      router.refresh();
    } catch {
      setClusterError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmDeleteCluster() {
    if (busy !== null || !deletingCluster) return;
    setDeleteClusterError(null);
    setClusterNotice(null);

    const clusterIdToDelete = deletingCluster.id;
    const keySlot = `cluster:delete:${clusterIdToDelete}`;

    setBusy("cluster-delete");
    try {
      const res = await fetch(`${CLUSTERS_BASE}/${encodeURIComponent(clusterIdToDelete)}`, {
        method: "DELETE",
        headers: {
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, clusterIdToDelete),
        },
      });
      settleKey(keys.current, keySlot, res.status);

      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setDeleteClusterError(resolveAdminApiError(m, json));
        return;
      }

      setClusters((prev) => prev.filter((item) => item.id !== clusterIdToDelete));
      setFaultDomains((prev) => prev.filter((fd) => fd.clusterId !== clusterIdToDelete));
      if (fdFilterClusterId === clusterIdToDelete) {
        setFdFilterClusterId("");
      }
      forgetRowActionsOpener();
      setDeletingCluster(null);
      setClusterNotice({ tone: "ok", text: c.deletedNotice });
      router.refresh();
    } catch {
      setDeleteClusterError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(null);
    }
  }

  function openCreateFd() {
    setEditingFd(null);
    setFdClusterId(fdFilterClusterId || clusters[0]?.id || "");
    setFdName("");
    setFdSlug("");
    setFdSlugEdited(false);
    setFdProvider("");
    setFdError(null);
    setFdFieldErrors({});
    setFdDrawerOpen(true);
  }

  function openEditFd(fd: FaultDomainDto) {
    setEditingFd(fd);
    setFdClusterId(fd.clusterId);
    setFdName(fd.name);
    setFdSlug(fd.slug);
    setFdSlugEdited(true);
    setFdProvider(fd.providerLabel);
    setFdError(null);
    setFdFieldErrors({});
    setFdDrawerOpen(true);
  }

  function closeFdDrawer() {
    if (busy === "fd-save") return;
    setFdDrawerOpen(false);
    setEditingFd(null);
    setFdError(null);
    setFdFieldErrors({});
  }

  async function handleSaveFd(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy !== null) return;
    setFdError(null);
    setFdFieldErrors({});
    setFdNotice(null);

    const cleanName = fdName.trim();
    const cleanSlug = fdSlug.trim();
    const cleanProvider = fdProvider.trim();
    const isEdit = editingFd !== null;

    const nextFieldErrors: Record<string, string> = {};
    if (!isEdit && !fdClusterId) {
      nextFieldErrors.clusterId = c.fdRequired;
    }
    if (!cleanName) {
      nextFieldErrors.name = c.fdRequired;
    }
    if (!isEdit) {
      if (!cleanSlug) {
        nextFieldErrors.slug = c.fdRequired;
      } else if (!SLUG_PATTERN.test(cleanSlug)) {
        nextFieldErrors.slug = c.slugInvalid;
      }
    }
    if (!cleanProvider) {
      nextFieldErrors.providerLabel = c.fdRequired;
    }

    const firstErrorMessage = Object.values(nextFieldErrors)[0];
    if (firstErrorMessage) {
      setFdFieldErrors(nextFieldErrors);
      setFdError(makeClientAdminError(firstErrorMessage, nextFieldErrors));
      return;
    }

    const payload = isEdit
      ? { name: cleanName, providerLabel: cleanProvider }
      : {
          clusterId: fdClusterId,
          name: cleanName,
          slug: cleanSlug,
          providerLabel: cleanProvider,
        };
    const sentBody = JSON.stringify(payload);
    const keySlot = isEdit ? `fd:edit:${editingFd.id}` : "fd:create";
    const url = isEdit
      ? `${FAULT_DOMAINS_BASE}/${encodeURIComponent(editingFd.id)}`
      : FAULT_DOMAINS_BASE;

    setBusy("fd-save");
    try {
      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, sentBody),
        },
        body: sentBody,
      });
      settleKey(keys.current, keySlot, res.status);

      const json = (await res.json().catch(() => null)) as { data?: FaultDomainDto } | null;
      if (!res.ok || !json?.data) {
        const resolved = resolveAdminApiError(m, json);
        setFdError(resolved);
        setFdFieldErrors({ ...resolved.fieldErrors });
        return;
      }

      const saved = json.data;
      setFaultDomains((prev) =>
        isEdit ? prev.map((item) => (item.id === saved.id ? saved : item)) : [...prev, saved],
      );
      if (!isEdit) {
        setClusters((prev) =>
          prev.map((cl) =>
            cl.id === saved.clusterId && cl.faultDomainCount !== undefined
              ? { ...cl, faultDomainCount: cl.faultDomainCount + 1 }
              : cl,
          ),
        );
      }
      setFdDrawerOpen(false);
      setEditingFd(null);
      setFdNotice({ tone: "ok", text: isEdit ? c.fdUpdatedNotice : c.fdCreatedNotice });
      router.refresh();
    } catch {
      setFdError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmDeleteFd() {
    if (busy !== null || !deletingFd) return;
    setDeleteFdError(null);
    setFdNotice(null);

    const fdIdToDelete = deletingFd.id;
    const parentClusterId = deletingFd.clusterId;
    const keySlot = `fd:delete:${fdIdToDelete}`;

    setBusy("fd-delete");
    try {
      const res = await fetch(`${FAULT_DOMAINS_BASE}/${encodeURIComponent(fdIdToDelete)}`, {
        method: "DELETE",
        headers: {
          "X-CSRF-Token": csrfToken,
          "Idempotency-Key": keyFor(keys.current, keySlot, fdIdToDelete),
        },
      });
      settleKey(keys.current, keySlot, res.status);

      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setDeleteFdError(resolveAdminApiError(m, json));
        return;
      }

      setFaultDomains((prev) => prev.filter((item) => item.id !== fdIdToDelete));
      setClusters((prev) =>
        prev.map((cl) =>
          cl.id === parentClusterId && cl.faultDomainCount !== undefined
            ? { ...cl, faultDomainCount: Math.max(0, cl.faultDomainCount - 1) }
            : cl,
        ),
      );
      forgetRowActionsOpener();
      setDeletingFd(null);
      setFdNotice({ tone: "ok", text: c.fdDeletedNotice });
      router.refresh();
    } catch {
      setDeleteFdError(makeClientAdminError(m.errors.generic));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <Panel
        title={c.title}
        description={c.hint}
        actions={
          <Button type="button" onClick={openCreateCluster}>
            <AddIcon aria-hidden />
            {c.createCluster}
          </Button>
        }
      >
        {clusterNotice ? (
          <div className="border-b px-5 py-3">
            <Alert
              variant={clusterNotice.tone === "down" ? "down" : "ok"}
              role={clusterNotice.tone === "down" ? "alert" : "status"}
            >
              <AlertDescription>{clusterNotice.text}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {clustersReadFailed ? (
          <div className="p-4">
            <LoadError m={m} />
          </div>
        ) : clusters.length === 0 ? (
          <div className="p-4">
            <EmptyState title={c.empty} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{c.colName}</TableHead>
                <TableHead className={FROM_MD}>{c.colRegion}</TableHead>
                <TableHead className={FROM_SM}>{c.colWireguard}</TableHead>
                <TableHead className={FROM_LG}>{c.colDefaultPool}</TableHead>
                <TableHead className={FROM_LG}>{c.colResources}</TableHead>
                <TableHead className="w-12 text-right">
                  <span className="sr-only">{t.colActions}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {clusters.map((cluster) => {
                const nodeCount = resolveClusterNodeCount(cluster, hosts);
                const fdCount =
                  cluster.faultDomainCount ??
                  faultDomains.filter((fd) => fd.clusterId === cluster.id).length;
                const poolCount =
                  cluster.poolCount ??
                  initialPools.filter((pool) => pool.clusterId === cluster.id).length;

                const wgPort = cluster.wireguardListenPort ?? DEFAULT_WG_PORT;
                const wgMtu = cluster.wireguardMtu ?? DEFAULT_WG_MTU;
                const defaultPool = cluster.defaultNodePoolId
                  ? poolMap.get(cluster.defaultNodePoolId)
                  : undefined;
                const nodesLabel =
                  nodeCount === 1 ? c.nodesOne : format(c.nodesCount, { n: nodeCount });
                const fdsLabel = fdCount === 1 ? c.fdsOne : format(c.fdsCount, { n: fdCount });
                const poolsLabel =
                  poolCount === 1 ? c.poolsOne : format(c.poolsCount, { n: poolCount });

                return (
                  <TableRow key={cluster.id}>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{cluster.name}</span>
                        {cluster.id === "cluster_default" ? <Tag>{c.defaultBadge}</Tag> : null}
                      </div>
                      <div className="font-mono text-caption text-muted">{cluster.slug}</div>
                      {cluster.description ? (
                        <div className="mt-0.5 text-caption text-muted">{cluster.description}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className={FROM_MD}>
                      {cluster.region ? (
                        <span>{cluster.region}</span>
                      ) : (
                        <span className="text-muted">{t.notAssigned}</span>
                      )}
                    </TableCell>
                    <TableCell className={cn(FROM_SM, "tabular-nums")}>
                      <div className="font-mono whitespace-nowrap">{cluster.wireguardCidr}</div>
                      <div
                        className="font-mono text-caption text-muted whitespace-nowrap tabular-nums"
                        title={`${c.wgPortLabel}: ${wgPort} · ${c.wgMtuLabel}: ${wgMtu}`}
                      >
                        {`${wgPort} / ${wgMtu}`}
                      </div>
                    </TableCell>
                    <TableCell className={FROM_LG}>
                      {defaultPool ? (
                        <span>{defaultPool.name}</span>
                      ) : cluster.defaultNodePoolId ? (
                        <span className="font-mono text-caption text-muted">
                          {cluster.defaultNodePoolId}
                        </span>
                      ) : (
                        <span className="text-muted">{t.notAssigned}</span>
                      )}
                    </TableCell>
                    <TableCell className={cn(FROM_LG, "tabular-nums")}>
                      <div className="whitespace-nowrap text-foreground">{nodesLabel}</div>
                      <div className="whitespace-nowrap text-caption text-muted">
                        {`${fdsLabel} · ${poolsLabel}`}
                      </div>
                    </TableCell>
                    <TableCell className="w-12 text-right">
                      <RowActions label={format(c.actionsFor, { name: cluster.name })}>
                        <RowActionsItem
                          icon={EditIcon}
                          disabled={busy !== null}
                          onSelect={() => openEditCluster(cluster)}
                        >
                          {c.editCluster}
                        </RowActionsItem>
                        {cluster.id !== "cluster_default" ? (
                          <>
                            <RowActionsSeparator />
                            <RowActionsItem
                              icon={DeleteIcon}
                              tone="destructive"
                              disabled={busy !== null}
                              onSelect={() => {
                                setDeleteClusterError(null);
                                setDeletingCluster(cluster);
                              }}
                            >
                              {c.deleteCluster}
                            </RowActionsItem>
                          </>
                        ) : null}
                      </RowActions>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Panel
        title={c.faultDomainsTitle}
        description={c.faultDomainsHint}
        actions={
          <Button type="button" onClick={openCreateFd} disabled={clusters.length === 0}>
            <AddIcon aria-hidden />
            {c.createFd}
          </Button>
        }
      >
        {fdNotice ? (
          <div className="border-b px-5 py-3">
            <Alert
              variant={fdNotice.tone === "down" ? "down" : "ok"}
              role={fdNotice.tone === "down" ? "alert" : "status"}
            >
              <AlertDescription>{fdNotice.text}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {faultDomainsReadFailed ? (
          <div className="p-4">
            <LoadError m={m} />
          </div>
        ) : (
          <>
            <div className="border-b px-5 py-3">
              <Toolbar>
                <NativeSelect
                  id="fault-domain-cluster-filter"
                  aria-label={c.fdFilterLabel}
                  wrapperClassName="w-56"
                  value={fdFilterClusterId}
                  onChange={(ev) => setFdFilterClusterId(ev.target.value)}
                >
                  <option value="">{c.fdFilterAll}</option>
                  {clusters.map((cluster) => (
                    <option key={cluster.id} value={cluster.id}>
                      {cluster.name}
                    </option>
                  ))}
                </NativeSelect>
              </Toolbar>
            </div>
            {filteredFaultDomains.length === 0 ? (
              <div className="p-4">
                <EmptyState title={c.faultDomainsEmpty} />
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{c.fdColName}</TableHead>
                    <TableHead className={FROM_SM}>{c.fdColCluster}</TableHead>
                    <TableHead className={FROM_MD}>{c.fdColProvider}</TableHead>
                    <TableHead className="w-12 text-right">
                      <span className="sr-only">{t.colActions}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredFaultDomains.map((fd) => {
                    const parentCluster = clusterMap.get(fd.clusterId);
                    return (
                      <TableRow key={fd.id}>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{fd.name}</span>
                            {fd.id === "fd_default" ? <Tag>{c.defaultBadge}</Tag> : null}
                          </div>
                          <div className="font-mono text-caption text-muted">{fd.slug}</div>
                        </TableCell>
                        <TableCell className={FROM_SM}>
                          {parentCluster ? (
                            <span>{parentCluster.name}</span>
                          ) : (
                            <span className="font-mono text-caption text-muted">
                              {fd.clusterId}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className={FROM_MD}>
                          <Tag>{fd.providerLabel}</Tag>
                        </TableCell>
                        <TableCell className="w-12 text-right">
                          <RowActions label={format(c.fdActionsFor, { name: fd.name })}>
                            <RowActionsItem
                              icon={EditIcon}
                              disabled={busy !== null}
                              onSelect={() => openEditFd(fd)}
                            >
                              {c.editFd}
                            </RowActionsItem>
                            {fd.id !== "fd_default" ? (
                              <>
                                <RowActionsSeparator />
                                <RowActionsItem
                                  icon={DeleteIcon}
                                  tone="destructive"
                                  disabled={busy !== null}
                                  onSelect={() => {
                                    setDeleteFdError(null);
                                    setDeletingFd(fd);
                                  }}
                                >
                                  {c.deleteFd}
                                </RowActionsItem>
                              </>
                            ) : null}
                          </RowActions>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </Panel>

      <Drawer
        open={clusterDrawerOpen}
        onOpenChange={(next) => {
          if (!next) closeClusterDrawer();
          else setClusterDrawerOpen(true);
        }}
        title={editingCluster ? c.drawerEditTitle : c.drawerCreateTitle}
        description={c.drawerDesc}
        className="max-w-xl"
      >
        <form id="cluster-form" onSubmit={handleSaveCluster} className="space-y-5" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="cluster-name">{c.nameLabel}</Label>
            <Input
              id="cluster-name"
              value={clusterName}
              placeholder={c.namePlaceholder}
              aria-invalid={
                Boolean(clusterFieldErrors.name) ||
                hasFieldError(clusterError, "name") ||
                undefined
              }
              aria-describedby={clusterFieldErrors.name ? "cluster-name-error" : undefined}
              onChange={(ev) => {
                const next = ev.target.value;
                setClusterName(next);
                if (!editingCluster && !clusterSlugEdited) {
                  setClusterSlug(slugifyClusterEntity(next));
                }
                clearClusterFieldError("name");
              }}
              maxLength={120}
              disabled={busy === "cluster-save"}
            />
            {clusterFieldErrors.name ? (
              <p id="cluster-name-error" className="text-caption text-down">
                {clusterFieldErrors.name}
              </p>
            ) : null}
          </div>

          {!editingCluster ? (
            <div className="space-y-1.5">
              <Label htmlFor="cluster-slug">{c.slugLabel}</Label>
              <Input
                id="cluster-slug"
                value={clusterSlug}
                aria-invalid={
                  Boolean(clusterFieldErrors.slug) ||
                  hasFieldError(clusterError, "slug") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "cluster-slug-hint",
                  clusterFieldErrors.slug ? "cluster-slug-error" : undefined,
                )}
                onChange={(ev) => {
                  setClusterSlugEdited(true);
                  setClusterSlug(ev.target.value);
                  clearClusterFieldError("slug");
                }}
                className="font-mono"
                maxLength={64}
                disabled={busy === "cluster-save"}
              />
              <p id="cluster-slug-hint" className="text-caption text-muted">
                {c.slugHint}
              </p>
              {clusterFieldErrors.slug ? (
                <p id="cluster-slug-error" className="text-caption text-down">
                  {clusterFieldErrors.slug}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="cluster-description">{c.descriptionLabel}</Label>
            <Input
              id="cluster-description"
              value={clusterDescription}
              placeholder={c.descriptionPlaceholder}
              aria-invalid={
                Boolean(clusterFieldErrors.description) ||
                hasFieldError(clusterError, "description") ||
                undefined
              }
              aria-describedby={
                clusterFieldErrors.description ? "cluster-description-error" : undefined
              }
              onChange={(ev) => {
                setClusterDescription(ev.target.value);
                clearClusterFieldError("description");
              }}
              maxLength={500}
              disabled={busy === "cluster-save"}
            />
            {clusterFieldErrors.description ? (
              <p id="cluster-description-error" className="text-caption text-down">
                {clusterFieldErrors.description}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="cluster-region">{c.regionLabel}</Label>
            <Input
              id="cluster-region"
              value={clusterRegion}
              placeholder={c.regionPlaceholder}
              aria-invalid={
                Boolean(clusterFieldErrors.region) ||
                hasFieldError(clusterError, "region") ||
                undefined
              }
              aria-describedby={clusterFieldErrors.region ? "cluster-region-error" : undefined}
              onChange={(ev) => {
                setClusterRegion(ev.target.value);
                clearClusterFieldError("region");
              }}
              maxLength={120}
              disabled={busy === "cluster-save"}
            />
            {clusterFieldErrors.region ? (
              <p id="cluster-region-error" className="text-caption text-down">
                {clusterFieldErrors.region}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="cluster-cidr">{c.cidrLabel}</Label>
            <Input
              id="cluster-cidr"
              value={clusterCidr}
              aria-invalid={
                Boolean(clusterFieldErrors.wireguardCidr) ||
                hasFieldError(clusterError, "wireguardCidr") ||
                undefined
              }
              aria-describedby={joinDescribedBy(
                "cluster-cidr-hint",
                clusterFieldErrors.wireguardCidr ? "cluster-cidr-error" : undefined,
              )}
              onChange={(ev) => {
                setClusterCidr(ev.target.value);
                clearClusterFieldError("wireguardCidr");
              }}
              className="font-mono"
              disabled={busy === "cluster-save" || isEditingCidrLocked}
            />
            <p id="cluster-cidr-hint" className="text-caption text-muted">
              {isEditingCidrLocked ? c.cidrLockedHint : c.cidrHint}
            </p>
            {clusterFieldErrors.wireguardCidr ? (
              <p id="cluster-cidr-error" className="text-caption text-down">
                {clusterFieldErrors.wireguardCidr}
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cluster-wg-port">{c.wgPortLabel}</Label>
              <Input
                id="cluster-wg-port"
                type="number"
                min={1024}
                max={65535}
                value={clusterPort}
                aria-invalid={
                  Boolean(clusterFieldErrors.wireguardListenPort) ||
                  hasFieldError(clusterError, "wireguardListenPort") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "cluster-wg-port-hint",
                  clusterFieldErrors.wireguardListenPort ? "cluster-wg-port-error" : undefined,
                )}
                onChange={(ev) => {
                  setClusterPort(ev.target.value);
                  clearClusterFieldError("wireguardListenPort");
                }}
                className="font-mono"
                disabled={busy === "cluster-save"}
              />
              <p id="cluster-wg-port-hint" className="text-caption text-muted">
                {c.wgPortHint}
              </p>
              {clusterFieldErrors.wireguardListenPort ? (
                <p id="cluster-wg-port-error" className="text-caption text-down">
                  {clusterFieldErrors.wireguardListenPort}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="cluster-wg-mtu">{c.wgMtuLabel}</Label>
              <Input
                id="cluster-wg-mtu"
                type="number"
                min={1280}
                max={1500}
                value={clusterMtu}
                aria-invalid={
                  Boolean(clusterFieldErrors.wireguardMtu) ||
                  hasFieldError(clusterError, "wireguardMtu") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "cluster-wg-mtu-hint",
                  clusterFieldErrors.wireguardMtu ? "cluster-wg-mtu-error" : undefined,
                )}
                onChange={(ev) => {
                  setClusterMtu(ev.target.value);
                  clearClusterFieldError("wireguardMtu");
                }}
                className="font-mono"
                disabled={busy === "cluster-save"}
              />
              <p id="cluster-wg-mtu-hint" className="text-caption text-muted">
                {c.wgMtuHint}
              </p>
              {clusterFieldErrors.wireguardMtu ? (
                <p id="cluster-wg-mtu-error" className="text-caption text-down">
                  {clusterFieldErrors.wireguardMtu}
                </p>
              ) : null}
            </div>
          </div>

          {editingCluster ? (
            <div className="space-y-1.5">
              <Label htmlFor="cluster-default-pool">{c.defaultPoolLabel}</Label>
              <NativeSelect
                id="cluster-default-pool"
                value={clusterDefaultPoolId}
                aria-invalid={
                  Boolean(clusterFieldErrors.defaultNodePoolId) ||
                  hasFieldError(clusterError, "defaultNodePoolId") ||
                  undefined
                }
                aria-describedby={joinDescribedBy(
                  "cluster-default-pool-hint",
                  clusterFieldErrors.defaultNodePoolId ? "cluster-default-pool-error" : undefined,
                )}
                onChange={(ev) => {
                  setClusterDefaultPoolId(ev.target.value);
                  clearClusterFieldError("defaultNodePoolId");
                }}
                disabled={busy === "cluster-save"}
              >
                <option value="">{c.defaultPoolNone}</option>
                {currentPoolUnavailableOption ? (
                  <option value={currentPoolUnavailableOption.id}>
                    {currentPoolUnavailableOption.label}
                  </option>
                ) : null}
                {eligibleDefaultPools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name}
                  </option>
                ))}
              </NativeSelect>
              <p id="cluster-default-pool-hint" className="text-caption text-muted">
                {c.defaultPoolHint}
              </p>
              {clusterFieldErrors.defaultNodePoolId ? (
                <p id="cluster-default-pool-error" className="text-caption text-down">
                  {clusterFieldErrors.defaultNodePoolId}
                </p>
              ) : null}
            </div>
          ) : null}

          <AdminApiErrorAlert error={clusterError} />

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy === "cluster-save"}
              onClick={closeClusterDrawer}
            >
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy === "cluster-save"}>
              {busy === "cluster-save"
                ? editingCluster
                  ? c.saving
                  : c.creating
                : editingCluster
                  ? c.saveSubmit
                  : c.createSubmit}
            </Button>
          </div>
        </form>
      </Drawer>

      <Dialog
        open={deletingCluster !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "cluster-delete") {
            setDeletingCluster(null);
            setDeleteClusterError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>
              {format(c.deleteTitle, { name: deletingCluster?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>{c.deleteBody}</DialogDescription>
          </DialogHeader>

          <AdminApiErrorAlert error={deleteClusterError} />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy === "cluster-delete"}
              onClick={() => {
                setDeletingCluster(null);
                setDeleteClusterError(null);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy === "cluster-delete"}
              onClick={handleConfirmDeleteCluster}
            >
              {busy === "cluster-delete" ? c.deleting : c.deleteConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Drawer
        open={fdDrawerOpen}
        onOpenChange={(next) => {
          if (!next) closeFdDrawer();
          else setFdDrawerOpen(true);
        }}
        title={editingFd ? c.fdDrawerEditTitle : c.fdDrawerCreateTitle}
        description={c.fdDrawerDesc}
        className="max-w-xl"
      >
        <form id="fault-domain-form" onSubmit={handleSaveFd} className="space-y-5" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="fd-cluster">{c.fdClusterLabel}</Label>
            <NativeSelect
              id="fd-cluster"
              value={fdClusterId}
              aria-invalid={
                Boolean(fdFieldErrors.clusterId) ||
                hasFieldError(fdError, "clusterId") ||
                undefined
              }
              aria-describedby={fdFieldErrors.clusterId ? "fd-cluster-error" : undefined}
              onChange={(ev) => {
                setFdClusterId(ev.target.value);
                clearFdFieldError("clusterId");
              }}
              disabled={busy === "fd-save" || editingFd !== null || clusters.length === 0}
            >
              {clusters.map((cluster) => (
                <option key={cluster.id} value={cluster.id}>
                  {cluster.name}
                </option>
              ))}
            </NativeSelect>
            {fdFieldErrors.clusterId ? (
              <p id="fd-cluster-error" className="text-caption text-down">
                {fdFieldErrors.clusterId}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="fd-name">{c.fdNameLabel}</Label>
            <Input
              id="fd-name"
              value={fdName}
              aria-invalid={
                Boolean(fdFieldErrors.name) || hasFieldError(fdError, "name") || undefined
              }
              aria-describedby={fdFieldErrors.name ? "fd-name-error" : undefined}
              onChange={(ev) => {
                const next = ev.target.value;
                setFdName(next);
                if (!editingFd && !fdSlugEdited) {
                  setFdSlug(slugifyClusterEntity(next));
                }
                clearFdFieldError("name");
              }}
              maxLength={120}
              disabled={busy === "fd-save"}
            />
            {fdFieldErrors.name ? (
              <p id="fd-name-error" className="text-caption text-down">
                {fdFieldErrors.name}
              </p>
            ) : null}
          </div>

          {!editingFd ? (
            <div className="space-y-1.5">
              <Label htmlFor="fd-slug">{c.fdSlugLabel}</Label>
              <Input
                id="fd-slug"
                value={fdSlug}
                aria-invalid={
                  Boolean(fdFieldErrors.slug) || hasFieldError(fdError, "slug") || undefined
                }
                aria-describedby={joinDescribedBy(
                  "fd-slug-hint",
                  fdFieldErrors.slug ? "fd-slug-error" : undefined,
                )}
                onChange={(ev) => {
                  setFdSlugEdited(true);
                  setFdSlug(ev.target.value);
                  clearFdFieldError("slug");
                }}
                className="font-mono"
                maxLength={64}
                disabled={busy === "fd-save"}
              />
              <p id="fd-slug-hint" className="text-caption text-muted">
                {c.slugHint}
              </p>
              {fdFieldErrors.slug ? (
                <p id="fd-slug-error" className="text-caption text-down">
                  {fdFieldErrors.slug}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="fd-provider">{c.fdProviderLabel}</Label>
            <Input
              id="fd-provider"
              value={fdProvider}
              placeholder={c.fdProviderPlaceholder}
              aria-invalid={
                Boolean(fdFieldErrors.providerLabel) ||
                hasFieldError(fdError, "providerLabel") ||
                undefined
              }
              aria-describedby={fdFieldErrors.providerLabel ? "fd-provider-error" : undefined}
              onChange={(ev) => {
                setFdProvider(ev.target.value);
                clearFdFieldError("providerLabel");
              }}
              maxLength={64}
              disabled={busy === "fd-save"}
            />
            {fdFieldErrors.providerLabel ? (
              <p id="fd-provider-error" className="text-caption text-down">
                {fdFieldErrors.providerLabel}
              </p>
            ) : null}
          </div>

          <AdminApiErrorAlert error={fdError} />

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy === "fd-save"}
              onClick={closeFdDrawer}
            >
              {m.common.cancel}
            </Button>
            <Button type="submit" disabled={busy === "fd-save" || clusters.length === 0}>
              {busy === "fd-save"
                ? editingFd
                  ? c.saving
                  : c.creating
                : editingFd
                  ? c.saveSubmit
                  : c.createFd}
            </Button>
          </div>
        </form>
      </Drawer>

      <Dialog
        open={deletingFd !== null}
        onOpenChange={(open) => {
          if (!open && busy !== "fd-delete") {
            setDeletingFd(null);
            setDeleteFdError(null);
          }
        }}
      >
        <DialogContent onCloseAutoFocus={returnFocusToRowActions}>
          <DialogHeader>
            <DialogTitle>
              {format(c.fdDeleteTitle, { name: deletingFd?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>{c.fdDeleteBody}</DialogDescription>
          </DialogHeader>

          <AdminApiErrorAlert error={deleteFdError} />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy === "fd-delete"}
              onClick={() => {
                setDeletingFd(null);
                setDeleteFdError(null);
              }}
            >
              {m.common.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy === "fd-delete"}
              onClick={handleConfirmDeleteFd}
            >
              {busy === "fd-delete" ? c.deleting : c.fdDeleteConfirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
