"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type {
  ClusterDto,
  DeleteHostResultDto,
  FaultDomainDto,
  HostDto,
  NodePoolDto,
} from "@hosting-panel/contracts";
import {
  AssignHostToPoolDialog,
  DeleteHostDialog,
  HostTopologyDrawer,
  ManualCleanupNotice,
} from "@/components/admin/host-management-dialogs";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Tag } from "@/components/ui/badge";
import { Facts } from "@/components/ui/facts";
import { FOCUS_RING } from "@/components/ui/focus";
import { Panel } from "@/components/ui/panel";
import { RowActions, RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import { EmptyState } from "@/components/ui/states";
import { StatusPill } from "@/components/ui/status-pill";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import {
  effectiveHostStatusView,
  networkExposureLabel,
  nodeRoleLabel,
} from "@/lib/host-status";
import { cn } from "@/lib/utils";

const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

const OpenIcon = ACTION_ICON.open;
const EditIcon = ACTION_ICON.edit;
const MoveIcon = ACTION_ICON.move;
const DeleteIcon = ACTION_ICON.delete;

export interface HostsTablePanelProps {
  csrfToken: string;
  initialHosts: HostDto[];
  clusters: ClusterDto[];
  faultDomains: FaultDomainDto[];
  pools: NodePoolDto[];
}

/**
 * Streamlined registered servers panel: 4 summary facts above a 5-column + RowActions table
 * with inline topology/network editing, pool assignment, and safe host removal with cleanup instructions.
 */
export function HostsTablePanel({
  csrfToken,
  initialHosts,
  clusters,
  faultDomains,
  pools,
}: HostsTablePanelProps) {
  const m = useMessages();
  const router = useRouter();
  const t = m.admin.hosts;
  const ha = t.hostActions;

  const [hosts, setHosts] = React.useState<HostDto[]>(initialHosts);
  React.useEffect(() => {
    setHosts(initialHosts);
  }, [initialHosts]);

  const [editingHost, setEditingHost] = React.useState<HostDto | null>(null);
  const [assigningHost, setAssigningHost] = React.useState<HostDto | null>(null);
  const [deletingHost, setDeletingHost] = React.useState<HostDto | null>(null);
  const [listNotice, setListNotice] = React.useState<{ tone: "ok" | "down"; text: string } | null>(
    null,
  );
  const [deletedCleanup, setDeletedCleanup] = React.useState<DeleteHostResultDto | null>(null);

  const clusterMap = React.useMemo(
    () => new Map(clusters.map((cluster) => [cluster.id, cluster])),
    [clusters],
  );
  const faultDomainMap = React.useMemo(
    () => new Map(faultDomains.map((fd) => [fd.id, fd])),
    [faultDomains],
  );

  const faultDomainCount =
    faultDomains.length > 0
      ? faultDomains.length
      : new Set(hosts.map((host) => host.faultDomainId).filter(Boolean)).size;
  const clusterCount =
    clusters.length > 0
      ? clusters.length
      : new Set(hosts.map((host) => host.clusterId).filter(Boolean)).size;
  const totalVcpu = hosts.reduce((acc, host) => acc + host.totalCpuMilli, 0) / 1000;

  return (
    <>
      <Panel title={t.listTitle} description={t.listHint}>
        <Facts
          items={[
            { label: t.total, value: hosts.length, context: t.totalNote },
            {
              label: t.cpu,
              value: format(t.vcpu, { n: totalVcpu }),
              context: t.cpuNote,
            },
            {
              label: t.topology,
              value: format(faultDomainCount === 1 ? t.topologyOne : t.topologyMany, {
                n: faultDomainCount,
              }),
              context: format(clusterCount === 1 ? t.clustersOne : t.clustersMany, {
                n: clusterCount,
              }),
            },
            { label: t.mode, value: t.modeValue, context: t.modeNote },
          ]}
        />

        {listNotice || deletedCleanup ? (
          <div className="space-y-3 border-t px-5 py-3">
            {listNotice ? (
              <Alert
                variant={listNotice.tone === "down" ? "down" : "ok"}
                role={listNotice.tone === "down" ? "alert" : "status"}
              >
                <AlertDescription>{listNotice.text}</AlertDescription>
              </Alert>
            ) : null}
            {deletedCleanup ? (
              <ManualCleanupNotice
                key={deletedCleanup.hostId}
                result={deletedCleanup}
                onDismiss={() => setDeletedCleanup(null)}
              />
            ) : null}
          </div>
        ) : null}

        <div className="border-t">
          {hosts.length === 0 ? (
            <div className="p-4">
              <EmptyState title={t.empty} />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.colHost}</TableHead>
                  <TableHead>{t.colStatus}</TableHead>
                  <TableHead className={FROM_MD}>{t.colTopology}</TableHead>
                  <TableHead className={FROM_MD}>{t.colRoles}</TableHead>
                  <TableHead className={FROM_SM}>{t.colNetwork}</TableHead>
                  <TableHead className="w-12 text-right">
                    <span className="sr-only">{t.colActions}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hosts.map((host) => {
                  const effective = effectiveHostStatusView(t, host);
                  const resolvedClusterName =
                    host.clusterName ??
                    (host.clusterId ? clusterMap.get(host.clusterId)?.name : undefined);
                  const resolvedFaultDomainName =
                    host.faultDomainName ??
                    (host.faultDomainId ? faultDomainMap.get(host.faultDomainId)?.name : undefined);
                  const primaryIp = host.publicIpv4 ?? host.privateIpv4 ?? host.ipv4Address;
                  const exposureLabel = host.networkExposure
                    ? networkExposureLabel(
                        { exposures: t.networkExposures, unknown: t.unknown },
                        host.networkExposure,
                      )
                    : host.transportMode === "local-uds"
                      ? ha.localNode
                      : null;

                  const secondaryNetworkParts: string[] = [];
                  if (host.wireguardIp) {
                    secondaryNetworkParts.push(format(ha.wgLabel, { ip: host.wireguardIp }));
                  }
                  if (
                    host.networkExposure === "nat-port-forwarded" &&
                    host.publicIpv4 &&
                    host.privateIpv4
                  ) {
                    secondaryNetworkParts.push(
                      format(ha.privateIpLabel, { ip: host.privateIpv4 }),
                    );
                  }

                  return (
                    <TableRow key={host.id}>
                      <TableCell>
                        <Link
                          href={`/admin/hosts/${host.id}`}
                          className={cn("font-medium text-foreground hover:underline", FOCUS_RING)}
                        >
                          {host.name}
                        </Link>
                        <div className="font-mono text-caption text-muted">{host.hostname}</div>
                      </TableCell>
                      <TableCell>
                        <StatusPill tone={effective.tone}>{effective.label}</StatusPill>
                      </TableCell>
                      <TableCell className={FROM_MD}>
                        {resolvedClusterName ? (
                          <div className="font-medium text-foreground">{resolvedClusterName}</div>
                        ) : host.clusterId ? (
                          <div className="font-mono text-foreground">{host.clusterId}</div>
                        ) : (
                          <div className="text-muted">{t.notAssigned}</div>
                        )}
                        {resolvedFaultDomainName ? (
                          <div className="text-caption text-muted">{resolvedFaultDomainName}</div>
                        ) : host.faultDomainId ? (
                          <div className="font-mono text-caption text-muted">
                            {host.faultDomainId}
                          </div>
                        ) : (
                          <div className="text-caption text-muted">{t.notAssigned}</div>
                        )}
                      </TableCell>
                      <TableCell className={FROM_MD}>
                        {host.nodeRoles && host.nodeRoles.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {host.nodeRoles.map((role) => (
                              <Tag key={role}>{nodeRoleLabel(t, role)}</Tag>
                            ))}
                          </div>
                        ) : (
                          <span className="text-muted">{t.notAssigned}</span>
                        )}
                      </TableCell>
                      <TableCell className={FROM_SM}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono whitespace-nowrap">{primaryIp}</span>
                          {exposureLabel ? <Tag>{exposureLabel}</Tag> : null}
                        </div>
                        {secondaryNetworkParts.length > 0 ? (
                          <div className="mt-0.5 font-mono text-caption text-muted whitespace-nowrap">
                            {secondaryNetworkParts.join(" · ")}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="w-12 text-right">
                        <RowActions label={format(ha.actionsFor, { name: host.name })}>
                          <RowActionsItem icon={OpenIcon} href={`/admin/hosts/${host.id}`}>
                            {ha.openDetails}
                          </RowActionsItem>
                          <RowActionsItem
                            icon={EditIcon}
                            onSelect={() => {
                              setListNotice(null);
                              setEditingHost(host);
                            }}
                          >
                            {ha.editTopology}
                          </RowActionsItem>
                          <RowActionsItem
                            icon={MoveIcon}
                            onSelect={() => {
                              setListNotice(null);
                              setAssigningHost(host);
                            }}
                          >
                            {ha.assignToPool}
                          </RowActionsItem>
                          {host.transportMode !== "local-uds" ? (
                            <>
                              <RowActionsSeparator />
                              <RowActionsItem
                                icon={DeleteIcon}
                                tone="destructive"
                                onSelect={() => {
                                  setListNotice(null);
                                  setDeletingHost(host);
                                }}
                              >
                                {ha.removeNode}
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
        </div>
      </Panel>

      <HostTopologyDrawer
        host={editingHost}
        open={editingHost !== null}
        onOpenChange={(open) => {
          if (!open) setEditingHost(null);
        }}
        csrfToken={csrfToken}
        clusters={clusters}
        faultDomains={faultDomains}
        onSaved={(updated) => {
          setHosts((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
          setListNotice({ tone: "ok", text: ha.savedNotice });
        }}
      />

      <AssignHostToPoolDialog
        host={assigningHost}
        pools={pools}
        clusters={clusters}
        open={assigningHost !== null}
        onOpenChange={(open) => {
          if (!open) setAssigningHost(null);
        }}
        csrfToken={csrfToken}
        onAssigned={() => {
          setListNotice({ tone: "ok", text: t.pools.assignedNotice });
          router.refresh();
        }}
      />

      <DeleteHostDialog
        host={deletingHost}
        open={deletingHost !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingHost(null);
        }}
        csrfToken={csrfToken}
        onDeleted={(result) => {
          setHosts((prev) => prev.filter((item) => item.id !== result.hostId));
          setDeletedCleanup(result);
          setListNotice({ tone: "ok", text: ha.deletedNotice });
          router.refresh();
        }}
      />
    </>
  );
}
