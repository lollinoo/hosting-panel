import { notFound } from "next/navigation";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import { LoadError } from "@/components/shared/load-error";
import { PageLoadError } from "@/components/shared/page-notice";
import { LocalTime } from "@/components/shared/local-time";
import { getServerSession } from "@/lib/server-session";
import { telemetryNoteKey } from "@/lib/host-telemetry";
import {
  allocationStatusView,
  daemonStatusView,
  effectiveHostStatusView,
  hostModeLabel,
  hostTransportLabel,
  networkExposureLabel,
  nodeRoleLabel,
  runtimeBackendLabel,
  tunnelStatusView,
} from "@/lib/host-status";
import { pageTitle } from "@/lib/page-title";
import {
  fetchServerAdminBackupTargets,
  fetchServerAdminSites,
  fetchServerClusters,
  fetchServerFaultDomains,
  fetchServerHosts,
  fetchServerMe,
  fetchServerHost,
  fetchServerHostAllocations,
  fetchServerHostTelemetry,
} from "@/lib/server-api";
import { HostDetailActions } from "@/components/admin/host-detail-actions";
import { HostDetailManagementControls } from "@/components/admin/host-management-dialogs";
import { SharedReadinessPanel } from "@/components/admin/shared-readiness-panel";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Facts, type Fact } from "@/components/ui/facts";
import { EmptyState } from "@/components/ui/states";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Tag } from "@/components/ui/badge";
import { Meter } from "@/components/ui/meter";
import { StatusPill } from "@/components/ui/status-pill";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.hosts.title);

/** Below `sm` the allocations keep the id and the status; the organisation joins them at `sm`, the scope and the date at `md`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";

/** A fact's value that is a figure or a code: the code face at body size, so it does not shout as a headline would. */
const CODE = "font-mono text-body font-medium";

function formatGib(bytesStr: string): string {
  const bytes = Number(bytesStr);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0 GB";
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function calcUsagePercent(usedStr: string, totalStr: string): number {
  const used = Number(usedStr);
  const total = Number(totalStr);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0m";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export default async function AdminHostDetailPage({
  params,
}: {
  params: Promise<{ hostId: string }>;
}) {
  const { hostId } = await params;
  const session = await getServerSession();
  const locale = await getRequestLocale();
  const m = getMessages(locale);
  const t = m.admin.host;
  const hostRead = await fetchServerHost(hostId);

  // Only a 404 is a missing host: a timeout or a 5xx is a failed read and says so.
  if (!hostRead.ok) {
    if (hostRead.outcome === "notFound") notFound();
    return <PageLoadError title={m.admin.hosts.title} m={m} />;
  }
  const host = hostRead.data;

  const [me, allocations, telemetryOverview, clusters, faultDomains, adminSites, allHosts, backupTargets] = await Promise.all([
    fetchServerMe(),
    fetchServerHostAllocations(hostId),
    fetchServerHostTelemetry(hostId),
    fetchServerClusters(),
    fetchServerFaultDomains(),
    fetchServerAdminSites().catch(() => null),
    fetchServerHosts({ fetchAll: true }).catch(() => null),
    fetchServerAdminBackupTargets().catch(() => null),
  ]);
  const hostedSites = (adminSites?.sites ?? [])
    .filter((site) => site.hostId === host.id)
    .map((site) => ({ id: site.id, name: site.name, status: site.status }));
  const peerHosts = (allHosts ?? []).filter((peer) => peer.id !== host.id);
  const s3Targets = (backupTargets?.targets ?? [])
    .filter((target) => target.kind === "s3" && target.enabled && !target.archivedAt)
    .map((target) => ({ id: target.id, name: target.name, enabled: target.enabled }));

  // Both reads failing leaves the backend unknown: that is a failed read, not a disabled runtime.
  const runtimeReadFailed = telemetryOverview === null && me === null;
  const runtimeBackend =
    telemetryOverview?.runtimeBackend ??
    me?.platformCapabilities.runtimeBackend ??
    "disabled";
  const isRuntimeEnabled = runtimeBackend !== "disabled";
  const telemetry = telemetryOverview?.telemetry ?? null;
  const daemons = telemetryOverview?.daemons ?? [];

  const executorHeartbeat = daemons.find((d) => d.component === "docker_executor");
  const hostAgentHeartbeat = daemons.find((d) => d.component === "host_agent");

  const status = effectiveHostStatusView(m.admin.hosts, host);
  const cpuTitle = format(t.cpuTitle, { n: host.totalCpuMilli / 1000 });
  const ramPercent = telemetry
    ? calcUsagePercent(telemetry.memoryUsedBytes, telemetry.memoryTotalBytes)
    : 0;
  const storagePercent = telemetry
    ? calcUsagePercent(telemetry.storageUsedBytes, telemetry.storageTotalBytes)
    : 0;

  /** The headline number of a level, and its meter under it: the bar carries the level, the number is the only place it is written. */
  const level = (text: string, value: number, label: string) => (
    <>
      <div>{text}</div>
      <div className="mt-2">
        <Meter value={value} label={label} showValue={false} />
      </div>
    </>
  );
  const capacity: Fact[] = telemetry
    ? [
        { label: cpuTitle, value: level(`${telemetry.cpuUsagePercent.toFixed(1)}%`, telemetry.cpuUsagePercent, cpuTitle), context: format(t.cpuLive, { n: host.totalCpuMilli }) },
        {
          label: t.ramTitle,
          value: level(`${ramPercent}%`, ramPercent, t.ramTitle),
          context: format(t.usedOf, { used: formatGib(telemetry.memoryUsedBytes), total: formatGib(telemetry.memoryTotalBytes) }),
        },
        {
          label: t.storageTitle,
          value: level(`${storagePercent}%`, storagePercent, t.storageTitle),
          context: format(t.usedOf, { used: formatGib(telemetry.storageUsedBytes), total: formatGib(telemetry.storageTotalBytes) }),
        },
      ]
    : [
        { label: cpuTitle, value: format(m.admin.hosts.vcpu, { n: host.totalCpuMilli / 1000 }), context: format(t.cpuStatic, { n: host.totalCpuMilli }) },
        { label: t.ramTitle, value: formatGib(host.totalMemoryBytes), context: format(t.bytesTotal, { n: host.totalMemoryBytes }) },
        { label: t.storageTitle, value: formatGib(host.totalStorageBytes), context: t.storageNote },
      ];

  const daemonWords = { statuses: t.daemonStatuses, waiting: t.waiting, disabled: t.disabled, unknown: m.admin.hosts.unknown };
  const heartbeat = (label: string, beat: typeof executorHeartbeat): Fact => {
    const view = daemonStatusView(daemonWords, beat?.status, isRuntimeEnabled);
    return {
      label,
      value: <StatusPill tone={view.tone}>{view.label}</StatusPill>,
      context: beat ? (
        <LocalTime iso={beat.lastSeenAt} locale={locale} sentence={format(t.heartbeat, { version: beat.version, time: "{time}" })} timeOnly />
      ) : (
        t.noHeartbeat
      ),
    };
  };

  const backendLabel = runtimeBackendLabel({ backends: t.backends, unknown: t.backendUnknown }, runtimeBackend);
  const runtimeLine = isRuntimeEnabled ? format(t.runtimeActive, { backend: backendLabel }) : t.runtimePlanned;
  const runtimeTone = isRuntimeEnabled ? "ok" : "idle";
  const allocationWords = { statuses: t.allocStatuses, unknown: m.admin.hosts.unknown };
  const clusterName =
    host.clusterName ??
    (host.clusterId
      ? (clusters?.find((c) => c.id === host.clusterId)?.name ?? host.clusterId)
      : null);
  const resolvedFaultDomainName =
    host.faultDomainName ??
    (host.faultDomainId
      ? faultDomains?.find((fd) => fd.id === host.faultDomainId)?.name
      : undefined) ??
    null;
  const faultDomainDisplay = resolvedFaultDomainName ?? host.faultDomainId ?? null;
  const tunnelView = tunnelStatusView(
    { ...m.admin.hosts.tunnel, unknown: m.admin.hosts.unknown },
    host.transportMode,
    host.tunnelConnected,
  );
  const exposureLabel = networkExposureLabel(
    { exposures: m.admin.hosts.networkExposures, unknown: m.admin.hosts.unknown },
    host.networkExposure,
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={host.name}
        subtitle={<span className="font-mono">{format(t.hostLine, { hostname: host.hostname, ip: host.ipv4Address })}</span>}
        status={
          <>
            <StatusPill tone={status.tone}>{status.label}</StatusPill>
            <Tag>{hostModeLabel(m.admin.hosts, host.hostingMode)}</Tag>
            {/* The backend is a kind of runtime, not a state: the same label whichever it is. */}
            {!runtimeReadFailed && <Tag>{backendLabel}</Tag>}
          </>
        }
      />

      <Tabs defaultValue="overview" className="w-full">
        <TabsList>
          <TabsTrigger value="overview">{t.tabOverview}</TabsTrigger>
          <TabsTrigger value="allocations">{t.tabAllocations}</TabsTrigger>
          <TabsTrigger value="boundaries">{t.tabBoundaries}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-6 space-y-6">
          <Panel
            title={t.telemetryTitle}
            description={t.telemetryHint}
            actions={
              telemetry ? (
                <LocalTime iso={telemetry.collectedAt} locale={locale} sentence={format(t.updatedAt, { time: "{time}" })} timeOnly className="font-mono text-caption text-muted" />
              ) : undefined
            }
          >
            <Facts items={capacity} />
            {runtimeReadFailed ? (
              <div className="border-t p-4">
                <LoadError m={m} />
              </div>
            ) : (
              <>
                <div className="border-t">
                  {telemetry ? (
                    <Facts
                      items={[
                        { label: t.kernel, value: <span className={CODE}>{telemetry.kernelVersion}</span> },
                        { label: t.uptime, value: <span className={CODE}>{formatUptime(telemetry.uptimeSeconds)}</span> },
                        {
                          label: t.docker,
                          value: <StatusPill tone={telemetry.dockerEngineReachable ? "ok" : "down"}>{telemetry.dockerEngineReachable ? t.reachable : t.unreachable}</StatusPill>,
                        },
                      ]}
                    />
                  ) : (
                    <p className="px-5 py-4 text-body text-muted">{format(t[telemetryNoteKey(runtimeBackend)], { backend: runtimeBackend })}</p>
                  )}
                </div>
                <div className="border-t">
                  <Facts items={[heartbeat("hp-docker-executor", executorHeartbeat), heartbeat("hp-host-agent", hostAgentHeartbeat)]} />
                </div>
              </>
            )}
          </Panel>

          <Panel title={t.configTitle} description={t.configHint}>
            <Facts
              items={[
                { label: t.uniqueId, value: <span className={`${CODE} break-all`}>{host.id}</span> },
                {
                  label: t.ipv6,
                  value: host.ipv6Address ? <span className={`${CODE} break-all`}>{host.ipv6Address}</span> : <span className="text-body font-medium text-muted">{t.notConfigured}</span>,
                },
                {
                  label: t.securityReview,
                  value: <StatusPill tone={host.securityReviewed ? "ok" : "warn"}>{host.securityReviewed ? t.approved : t.notVerified}</StatusPill>,
                },
                { label: t.sharedApproval, value: <StatusPill tone="idle">{t.sharedDisabled}</StatusPill> },
              ]}
            />
            <div className="border-t">
              <Facts
                items={[
                  {
                    label: t.cluster,
                    value: clusterName ? (
                      clusterName === host.clusterId ? (
                        <span className={`${CODE} break-all`}>{clusterName}</span>
                      ) : (
                        clusterName
                      )
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.faultDomain,
                    value: faultDomainDisplay ? (
                      resolvedFaultDomainName ? (
                        faultDomainDisplay
                      ) : (
                        <span className={`${CODE} break-all`}>{faultDomainDisplay}</span>
                      )
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.nodeRoles,
                    value:
                      host.nodeRoles && host.nodeRoles.length > 0 ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {host.nodeRoles.map((role) => (
                            <Tag key={role}>{nodeRoleLabel(m.admin.hosts, role)}</Tag>
                          ))}
                        </div>
                      ) : (
                        <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                      ),
                  },
                  {
                    label: t.fencingEpoch,
                    value:
                      host.fencingEpoch !== undefined ? (
                        <span className={CODE}>{host.fencingEpoch}</span>
                      ) : (
                        <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                      ),
                  },
                ]}
              />
            </div>
            <div className="border-t">
              <Facts
                items={[
                  {
                    label: t.transportMode,
                    value: host.transportMode ? (
                      hostTransportLabel(m.admin.hosts, host.transportMode)
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.wireguardIp,
                    value: host.wireguardIp ? (
                      <span className={`${CODE} break-all`}>{host.wireguardIp}</span>
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.outboundTunnel,
                    value: tunnelView ? (
                      <StatusPill tone={tunnelView.tone}>{tunnelView.label}</StatusPill>
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                ]}
              />
            </div>
            <div className="border-t">
              <Facts
                items={[
                  {
                    label: t.networkExposure,
                    value: <Tag>{exposureLabel}</Tag>,
                  },
                  {
                    label: t.privateIpv4,
                    value: host.privateIpv4 ? (
                      <span className={`${CODE} break-all`}>{host.privateIpv4}</span>
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.publicIpv4,
                    value: host.publicIpv4 ? (
                      <span className={`${CODE} break-all`}>{host.publicIpv4}</span>
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                  {
                    label: t.wireguardEndpoint,
                    value: host.wireguardEndpoint ? (
                      <span className={`${CODE} break-all`}>{host.wireguardEndpoint}</span>
                    ) : (
                      <span className="text-body font-medium text-muted">{t.notConfigured}</span>
                    ),
                  },
                ]}
              />
            </div>
          </Panel>

          <HostDetailManagementControls
            host={host}
            csrfToken={session?.csrfToken ?? ""}
            clusters={clusters ?? []}
            faultDomains={faultDomains ?? []}
            hostedSites={hostedSites}
            peerHosts={peerHosts}
            s3Targets={s3Targets}
          />
        </TabsContent>

        <TabsContent value="allocations" className="mt-6 space-y-6">
          <Panel title={t.allocTitle} description={t.allocHint}>
            {/* null = the read failed, which is not "the server is free". */}
            {allocations === null ? (
              <div className="p-4">
                <LoadError m={m} />
              </div>
            ) : allocations.length === 0 ? (
              <div className="p-4">
                <EmptyState title={t.allocEmpty} />
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.allocId}</TableHead>
                    <TableHead className={FROM_SM}>{t.allocOrg}</TableHead>
                    <TableHead>{t.allocStatus}</TableHead>
                    <TableHead className={FROM_MD}>{t.allocScope}</TableHead>
                    <TableHead className={FROM_MD}>{t.allocCreated}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {allocations.map((alloc) => {
                    const view = allocationStatusView(allocationWords, alloc.status);
                    return (
                      <TableRow key={alloc.id}>
                        <TableCell className="font-mono">{alloc.id}</TableCell>
                        <TableCell className={FROM_SM}>{alloc.organizationId}</TableCell>
                        <TableCell>
                          <StatusPill tone={view.tone}>{view.label}</StatusPill>
                        </TableCell>
                        <TableCell className={FROM_MD}>
                          <Tag>{alloc.dedicatedScope ? t.exclusive : t.shared}</Tag>
                        </TableCell>
                        <TableCell className={`font-mono text-muted ${FROM_MD}`}>
                          <LocalTime iso={alloc.createdAt} locale={locale} />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Panel>
        </TabsContent>

        <TabsContent value="boundaries" className="mt-6 space-y-6">
          {runtimeReadFailed ? (
            <LoadError m={m} />
          ) : (
            <div className="grid gap-5 md:grid-cols-2">
              {[
                { title: t.executorTitle, body: t.executorBody },
                { title: t.agentTitle, body: t.agentBody },
              ].map((service) => (
                <Panel key={service.title} title={service.title}>
                  <div className="space-y-2 px-5 py-4">
                    <StatusPill tone={runtimeTone}>{runtimeLine}</StatusPill>
                    <p className="text-body text-muted">{service.body}</p>
                  </div>
                </Panel>
              ))}
            </div>
          )}

          <SharedReadinessPanel
            hostId={host.id}
            initialNodePoolId={host.nodePoolId}
            initialReport={host.sharedReadiness}
            initialCheckedAt={host.sharedReadinessCheckedAt}
          />

          <HostDetailActions hostId={host.id} csrfToken={session?.csrfToken} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
