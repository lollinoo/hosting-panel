import Link from "next/link";
import { format, getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import {
  fetchServerClustersResult,
  fetchServerFaultDomainsResult,
  fetchServerHosts,
  fetchServerNodeEnrollmentsResult,
  fetchServerNodePoolsResult,
} from "@/lib/server-api";
import {
  hostModeLabel,
  hostStatusView,
  hostTransportLabel,
  nodeRoleLabel,
  tunnelStatusView,
} from "@/lib/host-status";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { cn } from "@/lib/utils";
import { NodeEnrollmentPanel } from "@/components/admin/node-enrollment-panel";
import { NodePoolsPanel } from "@/components/admin/node-pools-panel";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { Panel } from "@/components/ui/panel";
import { Facts } from "@/components/ui/facts";
import { EmptyState } from "@/components/ui/states";
import { FOCUS_RING } from "@/components/ui/focus";
import { StatusPill } from "@/components/ui/status-pill";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table";
import { Tag } from "@/components/ui/badge";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.hosts.title);

/** Below `sm` the table keeps the name and the status; address and transport join at `sm`, topology/hardware at `md`, WireGuard/mode at `lg`, security at `xl`. */
const FROM_SM = "hidden sm:table-cell";
const FROM_MD = "hidden md:table-cell";
const FROM_LG = "hidden lg:table-cell";
const FROM_XL = "hidden xl:table-cell";

function formatStorageGib(bytesStr: string): string {
  const bytes = Number(bytesStr);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0";
  return (bytes / (1024 * 1024 * 1024)).toFixed(0);
}

export default async function AdminHostsPage() {
  const [m, session, hosts] = await Promise.all([
    getRequestLocale().then(getMessages),
    getServerSession(),
    fetchServerHosts(),
  ]);
  const t = m.admin.hosts;
  // A failed read is not "no server": no count, no empty row, until the list is read.
  if (hosts === null) return <PageLoadError title={t.title} m={m} />;

  const [clustersRes, faultDomainsRes, enrollmentsRes, nodePoolsRes] = await Promise.all([
    fetchServerClustersResult(),
    fetchServerFaultDomainsResult(),
    fetchServerNodeEnrollmentsResult(),
    fetchServerNodePoolsResult(),
  ]);

  const clusters = clustersRes.ok ? clustersRes.data : [];
  const faultDomains = faultDomainsRes.ok ? faultDomainsRes.data : [];
  const enrollments = enrollmentsRes.ok ? enrollmentsRes.data : [];
  const nodePools = nodePoolsRes.ok ? nodePoolsRes.data : [];
  const enrollmentsReadFailed = !enrollmentsRes.ok && enrollmentsRes.outcome === "error";
  const nodePoolsReadFailed = !nodePoolsRes.ok && nodePoolsRes.outcome === "error";
  const clustersReadFailed = !clustersRes.ok && clustersRes.outcome === "error";
  const topologyReadFailed =
    clustersReadFailed ||
    (!faultDomainsRes.ok && faultDomainsRes.outcome === "error");

  const faultDomainCount =
    faultDomains.length > 0
      ? faultDomains.length
      : new Set(hosts.map((h) => h.faultDomainId).filter(Boolean)).size;
  const clusterCount =
    clusters.length > 0
      ? clusters.length
      : new Set(hosts.map((h) => h.clusterId).filter(Boolean)).size;

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />

      <Panel title={t.listTitle} description={t.listHint}>
        <Facts
          items={[
            { label: t.total, value: hosts.length, context: t.totalNote },
            {
              label: t.cpu,
              value: format(t.vcpu, { n: hosts.reduce((acc, h) => acc + h.totalCpuMilli, 0) / 1000 }),
              context: t.cpuNote,
            },
            {
              label: t.topology,
              value: format(faultDomainCount === 1 ? t.topologyOne : t.topologyMany, { n: faultDomainCount }),
              context: format(clusterCount === 1 ? t.clustersOne : t.clustersMany, { n: clusterCount }),
            },
            { label: t.mode, value: t.modeValue, context: t.modeNote },
          ]}
        />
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
                  <TableHead className={FROM_SM}>{t.colIp}</TableHead>
                  <TableHead>{t.colStatus}</TableHead>
                  <TableHead className={FROM_MD}>{t.colFaultDomain}</TableHead>
                  <TableHead className={FROM_MD}>{t.colRoles}</TableHead>
                  <TableHead className={FROM_SM}>{t.colTransport}</TableHead>
                  <TableHead className={FROM_LG}>{t.colWireguardIp}</TableHead>
                  <TableHead className={FROM_LG}>{t.colMode}</TableHead>
                  <TableHead className={FROM_MD}>{t.colHardware}</TableHead>
                  <TableHead className={FROM_XL}>{t.colSecurity}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hosts.map((host) => {
                  const status = hostStatusView(t, host.status);
                  const tunnelView = tunnelStatusView(
                    { ...t.tunnel, unknown: t.unknown },
                    host.transportMode,
                    host.tunnelConnected,
                  );
                  return (
                    <TableRow key={host.id}>
                      <TableCell>
                        <Link href={`/admin/hosts/${host.id}`} className={cn("font-medium text-foreground hover:underline", FOCUS_RING)}>
                          {host.name}
                        </Link>
                        <div className="font-mono text-caption text-muted">{host.hostname}</div>
                      </TableCell>
                      <TableCell className={cn("font-mono", FROM_SM)}>{host.ipv4Address}</TableCell>
                      <TableCell>
                        <StatusPill tone={status.tone}>{status.label}</StatusPill>
                      </TableCell>
                      <TableCell className={FROM_MD}>
                        {host.faultDomainName ? (
                          <span>{host.faultDomainName}</span>
                        ) : host.faultDomainId ? (
                          <span className="font-mono text-caption text-muted">{host.faultDomainId}</span>
                        ) : (
                          <span className="text-muted">{t.notAssigned}</span>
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
                        {host.transportMode ? (
                          <div className="space-y-1">
                            <div>{hostTransportLabel(t, host.transportMode)}</div>
                            {host.transportMode === "remote-outbound" && tunnelView ? (
                              <StatusPill tone={tunnelView.tone}>{tunnelView.label}</StatusPill>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-muted">{t.notAssigned}</span>
                        )}
                      </TableCell>
                      <TableCell className={FROM_LG}>
                        {host.wireguardIp ? (
                          <span className="font-mono">{host.wireguardIp}</span>
                        ) : (
                          <span className="text-muted">{t.notAssigned}</span>
                        )}
                      </TableCell>
                      <TableCell className={FROM_LG}>
                        <Tag>{hostModeLabel(t, host.hostingMode)}</Tag>
                      </TableCell>
                      <TableCell className={cn("text-muted", FROM_MD)}>
                        <div>{format(t.vcpu, { n: host.totalCpuMilli / 1000 })}</div>
                        <div>{format(t.ram, { n: (Number(host.totalMemoryBytes) / (1024 * 1024 * 1024)).toFixed(1) })}</div>
                        <div>{format(t.storage, { n: formatStorageGib(host.totalStorageBytes) })}</div>
                      </TableCell>
                      <TableCell className={FROM_XL}>
                        <StatusPill tone={host.securityReviewed ? "ok" : "warn"}>{host.securityReviewed ? t.reviewed : t.pending}</StatusPill>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
      </Panel>

      <NodePoolsPanel
        csrfToken={session?.csrfToken ?? ""}
        initialPools={nodePools}
        initialClusters={clusters}
        hosts={hosts}
        poolsReadFailed={nodePoolsReadFailed}
        clustersReadFailed={clustersReadFailed}
      />

      <NodeEnrollmentPanel
        csrfToken={session?.csrfToken ?? ""}
        initialClusters={clusters}
        initialFaultDomains={faultDomains}
        initialEnrollments={enrollments}
        initialNodePools={nodePools}
        enrollmentsReadFailed={enrollmentsReadFailed}
        topologyReadFailed={topologyReadFailed}
      />
    </div>
  );
}
