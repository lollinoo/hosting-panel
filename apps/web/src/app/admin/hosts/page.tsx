import { getMessages } from "@/i18n";
import { getRequestLocale } from "@/i18n/server";
import {
  fetchServerClustersResult,
  fetchServerFaultDomainsResult,
  fetchServerHosts,
  fetchServerNodeEnrollmentsResult,
  fetchServerNodePoolsResult,
} from "@/lib/server-api";
import { pageTitle } from "@/lib/page-title";
import { getServerSession } from "@/lib/server-session";
import { ClustersPanel } from "@/components/admin/clusters-panel";
import { HostsTablePanel } from "@/components/admin/hosts-table-panel";
import { NodeEnrollmentPanel } from "@/components/admin/node-enrollment-panel";
import { NodePoolsPanel } from "@/components/admin/node-pools-panel";
import { PageLoadError } from "@/components/shared/page-notice";
import { PageHeader } from "@/components/ui/page-header";
import { LinkTabs } from "@/components/ui/tabs";

export const dynamic = "force-dynamic";

export const generateMetadata = () => pageTitle((m) => m.admin.hosts.title);

type HostsTab = "servers" | "clusters" | "pools" | "onboarding";

const VALID_TABS = new Set<HostsTab>(["servers", "clusters", "pools", "onboarding"]);

function parseHostsTab(raw: string | string[] | undefined): HostsTab {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && VALID_TABS.has(value as HostsTab) ? (value as HostsTab) : "servers";
}

export default async function AdminHostsPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string | string[] }>;
} = {}) {
  const [m, session, hosts, resolvedSearchParams] = await Promise.all([
    getRequestLocale().then(getMessages),
    getServerSession(),
    fetchServerHosts(),
    searchParams ?? Promise.resolve(undefined),
  ]);
  const t = m.admin.hosts;
  // A failed read is not "no server": no count, no empty row, until the list is read.
  if (hosts === null) return <PageLoadError title={t.title} m={m} />;

  const activeTab = parseHostsTab(resolvedSearchParams?.tab);

  const [clustersRes, faultDomainsRes, nodePoolsRes, enrollmentsRes] = await Promise.all([
    fetchServerClustersResult(),
    activeTab !== "pools"
      ? fetchServerFaultDomainsResult()
      : Promise.resolve({ ok: true as const, data: [] }),
    fetchServerNodePoolsResult(),
    activeTab === "onboarding"
      ? fetchServerNodeEnrollmentsResult()
      : Promise.resolve({ ok: true as const, data: [] }),
  ]);

  const clusters = clustersRes.ok ? clustersRes.data : [];
  const faultDomains = faultDomainsRes.ok ? faultDomainsRes.data : [];
  const nodePools = nodePoolsRes.ok ? nodePoolsRes.data : [];
  const enrollments = enrollmentsRes.ok ? enrollmentsRes.data : [];

  const clustersReadFailed = !clustersRes.ok && clustersRes.outcome === "error";
  const faultDomainsReadFailed = !faultDomainsRes.ok && faultDomainsRes.outcome === "error";
  const nodePoolsReadFailed = !nodePoolsRes.ok && nodePoolsRes.outcome === "error";
  const enrollmentsReadFailed = !enrollmentsRes.ok && enrollmentsRes.outcome === "error";
  const topologyReadFailed = clustersReadFailed || faultDomainsReadFailed;
  const csrfToken = session?.csrfToken ?? "";

  return (
    <div className="space-y-6">
      <PageHeader title={t.title} subtitle={t.subtitle} />

      <LinkTabs
        label={t.tabs.label}
        items={[
          { href: "/admin/hosts", label: t.tabs.servers, current: activeTab === "servers" },
          {
            href: "/admin/hosts?tab=clusters",
            label: t.tabs.clusters,
            current: activeTab === "clusters",
          },
          { href: "/admin/hosts?tab=pools", label: t.tabs.pools, current: activeTab === "pools" },
          {
            href: "/admin/hosts?tab=onboarding",
            label: t.tabs.onboarding,
            current: activeTab === "onboarding",
          },
        ]}
      />

      {activeTab === "servers" ? (
        <HostsTablePanel
          csrfToken={csrfToken}
          initialHosts={hosts}
          clusters={clusters}
          faultDomains={faultDomains}
          pools={nodePools}
        />
      ) : activeTab === "clusters" ? (
        <ClustersPanel
          csrfToken={csrfToken}
          initialClusters={clusters}
          initialFaultDomains={faultDomains}
          initialPools={nodePools}
          hosts={hosts}
          clustersReadFailed={clustersReadFailed}
          faultDomainsReadFailed={faultDomainsReadFailed}
          poolsReadFailed={nodePoolsReadFailed}
        />
      ) : activeTab === "pools" ? (
        <NodePoolsPanel
          csrfToken={csrfToken}
          initialPools={nodePools}
          initialClusters={clusters}
          hosts={hosts}
          poolsReadFailed={nodePoolsReadFailed}
          clustersReadFailed={clustersReadFailed}
        />
      ) : (
        <NodeEnrollmentPanel
          csrfToken={csrfToken}
          initialClusters={clusters}
          initialFaultDomains={faultDomains}
          initialEnrollments={enrollments}
          initialNodePools={nodePools}
          enrollmentsReadFailed={enrollmentsReadFailed}
          topologyReadFailed={topologyReadFailed}
        />
      )}
    </div>
  );
}
