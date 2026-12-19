import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ClusterDto,
  DeleteHostResultDto,
  FaultDomainDto,
  HostDto,
  NodePoolDto,
} from "@hosting-panel/contracts";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/admin/hosts",
}));
vi.mock("@/components/ui/drawer", async () => {
  const { createElement: h } = await import("react");
  return {
    Drawer: ({
      open,
      title,
      description,
      children,
    }: {
      open?: boolean;
      title?: ReactNode;
      description?: ReactNode;
      children?: ReactNode;
    }) =>
      open
        ? h(
            "section",
            { "data-testid": "drawer" },
            h("h2", null, title),
            description ? h("p", null, description) : null,
            children,
          )
        : null,
  };
});
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part =
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? children : null,
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import { ClustersPanel } from "@/components/admin/clusters-panel";
import {
  AssignHostToPoolDialog,
  DeleteHostDialog,
  HostDetailManagementControls,
  HostTopologyDrawer,
  ManualCleanupNotice,
} from "@/components/admin/host-management-dialogs";
import { HostsTablePanel } from "@/components/admin/hosts-table-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Panel } from "@/components/ui/panel";
import { RowActionsItem } from "@/components/ui/row-actions";
import { ChipToggle, ToggleSwitch } from "@/components/ui/switch";
import { Toolbar } from "@/components/ui/toolbar";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-18T10:00:00.000Z";

const CLUSTER_DEFAULT: ClusterDto = {
  id: "cluster_default",
  name: "Primary EU Milan",
  slug: "default",
  description: "Control plane cluster",
  region: "eu-south-milan",
  wireguardCidr: "10.200.0.0/24",
  wireguardListenPort: 51820,
  wireguardMtu: 1420,
  defaultNodePoolId: "pool_ded_active",
  nodeCount: 2,
  poolCount: 3,
  faultDomainCount: 2,
  createdAt: NOW,
  updatedAt: NOW,
};

const CLUSTER_EMPTY: ClusterDto = {
  id: "cluster_fr_paris",
  name: "EU West Paris",
  slug: "eu-west-paris",
  description: null,
  region: null,
  wireguardCidr: "10.201.0.0/24",
  wireguardListenPort: 51821,
  wireguardMtu: 1400,
  defaultNodePoolId: null,
  nodeCount: 0,
  poolCount: 1,
  faultDomainCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
};

const CLUSTER_WITH_DRAINING_DEFAULT: ClusterDto = {
  ...CLUSTER_EMPTY,
  id: "cluster_draining_ref",
  name: "Cluster With Draining Default",
  slug: "cluster-draining-ref",
  region: "eu-central-1",
  defaultNodePoolId: "pool_ded_draining",
};

const FD_DEFAULT: FaultDomainDto = {
  id: "fd_default",
  clusterId: "cluster_default",
  name: "Default Zone",
  slug: "default",
  providerLabel: "Local DC",
  createdAt: NOW,
};

const FD_MILAN: FaultDomainDto = {
  id: "fd_se_milan",
  clusterId: "cluster_default",
  name: "ServerEasy Milan",
  slug: "servereasy-milan",
  providerLabel: "ServerEasy",
  createdAt: NOW,
};

const FD_PARIS: FaultDomainDto = {
  id: "fd_ovh_paris",
  clusterId: "cluster_fr_paris",
  name: "OVH Paris",
  slug: "ovh-paris",
  providerLabel: "OVHcloud",
  createdAt: NOW,
};

const POOL_DED_ACTIVE: NodePoolDto = {
  id: "pool_ded_active",
  clusterId: "cluster_default",
  name: "Dedicated Active",
  slug: "dedicated-active",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  nodeCount: 1,
  sharedReadyNodeCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_SHARED_ACTIVE: NodePoolDto = {
  id: "pool_shared_active",
  clusterId: "cluster_default",
  name: "Shared Active",
  slug: "shared-active",
  isolationPolicy: "shared",
  dedicatedOrganizationId: null,
  allowCustomCompose: false,
  status: "active",
  nodeCount: 0,
  sharedReadyNodeCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_DED_DRAINING: NodePoolDto = {
  id: "pool_ded_draining",
  clusterId: "cluster_default",
  name: "Dedicated Draining",
  slug: "dedicated-draining",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: false,
  status: "draining",
  nodeCount: 0,
  sharedReadyNodeCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_OTHER_CLUSTER: NodePoolDto = {
  id: "pool_paris_ded",
  clusterId: "cluster_fr_paris",
  name: "Paris Dedicated",
  slug: "paris-dedicated",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  nodeCount: 0,
  sharedReadyNodeCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const HOST_CONTROL_PLANE: HostDto = {
  id: "host_cp",
  name: "Control Plane",
  hostname: "cp.example.test",
  ipv4Address: "203.0.113.10",
  ipv6Address: null,
  status: "ready",
  hostingMode: "dedicated",
  totalCpuMilli: 8000,
  totalMemoryBytes: "17179869184",
  totalStorageBytes: "214748364800",
  securityReviewed: true,
  sharedApproved: false,
  metadata: {},
  createdAt: NOW,
  updatedAt: NOW,
  clusterId: "cluster_default",
  clusterName: "Primary EU Milan",
  faultDomainId: "fd_default",
  faultDomainName: "Default Zone",
  nodeRoles: ["control-plane", "edge"],
  transportMode: "local-uds",
  networkExposure: "public-direct",
  publicIpv4: "203.0.113.10",
  privateIpv4: "10.0.1.10",
  wireguardIp: "10.200.0.1",
  wireguardEndpoint: "203.0.113.10:51820",
};

const HOST_REMOTE_ONLINE: HostDto = {
  id: "host_worker_1",
  name: "Worker Milan 01",
  hostname: "worker-01.example.test",
  ipv4Address: "203.0.113.20",
  ipv6Address: null,
  status: "ready",
  hostingMode: "dedicated",
  totalCpuMilli: 4000,
  totalMemoryBytes: "8589934592",
  totalStorageBytes: "107374182400",
  securityReviewed: true,
  sharedApproved: false,
  metadata: {},
  createdAt: NOW,
  updatedAt: NOW,
  clusterId: "cluster_default",
  clusterName: "Primary EU Milan",
  faultDomainId: "fd_se_milan",
  faultDomainName: "ServerEasy Milan",
  nodeRoles: ["edge", "worker"],
  transportMode: "remote-outbound",
  tunnelConnected: true,
  networkExposure: "public-direct",
  publicIpv4: "203.0.113.20",
  privateIpv4: "10.0.1.20",
  wireguardIp: "10.200.0.2",
  wireguardEndpoint: "203.0.113.20:51820",
};

const HOST_REMOTE_OFFLINE: HostDto = {
  ...HOST_REMOTE_ONLINE,
  id: "host_worker_off",
  name: "Worker NAT Offline",
  hostname: "worker-nat.example.test",
  ipv4Address: "10.0.1.25",
  tunnelConnected: false,
  nodeRoles: ["worker"],
  networkExposure: "nat-outbound",
  privateIpv4: "10.0.1.25",
  publicIpv4: null,
  wireguardEndpoint: null,
};

const renderHtml = (node: ReactNode, m: typeof en = en) =>
  unescape(
    renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: m === en ? "en" : "it",
        messages: m,
        children: node as ReactElement,
      }),
    ),
  );

beforeEach(() => {
  router.push.mockReset();
  router.refresh.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ClustersPanel: Default pool column, Toolbar filter, CRUD, CIDR lock, and unchanged draining defaultPool preservation", () => {
  const baseProps = {
    csrfToken: "csrf-token-1",
    initialClusters: [CLUSTER_DEFAULT, CLUSTER_EMPTY],
    initialFaultDomains: [FD_DEFAULT, FD_MILAN, FD_PARIS],
    initialPools: [POOL_DED_ACTIVE, POOL_SHARED_ACTIVE, POOL_DED_DRAINING, POOL_OTHER_CLUSTER],
    hosts: [HOST_CONTROL_PLANE, HOST_REMOTE_ONLINE],
  };

  it("renders Default pool column, muted Unassigned for empty region (no em-dash), tabular-nums, and puts cluster filter in Toolbar", () => {
    const mounted = mountWithHooks(ClustersPanel, baseProps, en);
    const html = renderHtml(mounted.tree);

    expect(html).toContain(`>${en.admin.hosts.clusters.colDefaultPool}</th>`);
    expect(html).toContain("Dedicated Active");
    expect(html).toContain(en.admin.hosts.notAssigned);
    expect(html).not.toContain(">—<");
    expect(html).toContain("tabular-nums");

    // Cluster filter NativeSelect lives inside a Toolbar in Panel 2 body (not Panel.actions)
    const toolbars = els(mounted.tree).filter((e) => e.type === Toolbar);
    expect(toolbars).toHaveLength(1);
    const filterInsideToolbar = els(toolbars[0]!).find(
      (e) => e.type === NativeSelect && e.props.id === "fault-domain-cluster-filter",
    );
    expect(filterInsideToolbar).toBeDefined();
  });

  it("omits unchanged draining/unavailable defaultNodePoolId on PATCH while displaying currentPoolUnavailable option", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/nodes/clusters/cluster_draining_ref" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            data: { ...CLUSTER_WITH_DRAINING_DEFAULT, region: "eu-central-fra" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      ClustersPanel,
      {
        ...baseProps,
        initialClusters: [CLUSTER_WITH_DRAINING_DEFAULT],
      },
      en,
    );

    const editItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.editCluster,
    )!;
    (editItem.props.onSelect as () => void)();
    mounted.render();

    const defaultPoolSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "cluster-default-pool",
    )!;
    expect(defaultPoolSelect.props.value).toBe("pool_ded_draining");
    expect(renderHtml(defaultPoolSelect)).toContain(
      en.admin.hosts.clusters.currentPoolUnavailable.replace("{id}", "Dedicated Draining"),
    );

    // Edit region only, leave defaultNodePoolId untouched
    const regionInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "cluster-region",
    )!;
    (regionInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "eu-central-fra" },
    });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "cluster-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const patchCall = fetchMock.mock.calls.find(
      (call) =>
        call[0] === "/api/admin/nodes/clusters/cluster_draining_ref" && call[1]?.method === "PATCH",
    )!;
    const patchBody = JSON.parse(patchCall[1]!.body as string) as Record<string, unknown>;
    expect(patchBody.region).toBe("eu-central-fra");
    expect("defaultNodePoolId" in patchBody).toBe(false);
  });

  it("creates a cluster with auto-slugify, edits with CIDR lock and active-dedicated pool filtering, and renders blocker error on delete", async () => {
    const createdCluster: ClusterDto = {
      id: "cluster_de_fra",
      name: "EU Central Frankfurt",
      slug: "eu-central-frankfurt",
      description: "German edge nodes",
      region: "eu-central-fra",
      wireguardCidr: "10.202.0.0/24",
      wireguardListenPort: 51822,
      wireguardMtu: 1420,
      defaultNodePoolId: null,
      nodeCount: 0,
      poolCount: 0,
      faultDomainCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
    };

    let failDeleteOnce = true;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/nodes/clusters" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: createdCluster }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/nodes/clusters/cluster_default" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({
            data: { ...CLUSTER_DEFAULT, name: "Primary EU Milan Updated", region: "eu-south-1" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/nodes/clusters/cluster_fr_paris" && init?.method === "DELETE") {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          return new Response(
            JSON.stringify({
              error: {
                code: "RESOURCE_LOCKED",
                message: "Cluster has nodes",
                details: [{ reason: "cluster_has_nodes", message: "2 servers remain" }],
              },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: { deleted: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(ClustersPanel, baseProps, en);

    // cluster_default must NOT have a Delete cluster RowActionsItem
    const deleteClusterItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.deleteCluster,
    );
    expect(deleteClusterItems).toHaveLength(1);

    // 1. Create cluster
    const createBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.hosts.clusters.createCluster),
    )!;
    (createBtn.props.onClick as () => void)();
    mounted.render();

    const nameInput = els(mounted.tree).find((e) => e.type === Input && e.props.id === "cluster-name")!;
    (nameInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "EU Central Frankfurt" },
    });
    const descInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "cluster-description",
    )!;
    (descInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "German edge nodes" },
    });
    const regionInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "cluster-region",
    )!;
    (regionInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "eu-central-fra" },
    });
    const cidrInput = els(mounted.tree).find((e) => e.type === Input && e.props.id === "cluster-cidr")!;
    (cidrInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "10.202.0.0/24" },
    });
    const portInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "cluster-wg-port",
    )!;
    (portInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "51822" },
    });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "cluster-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/nodes/clusters",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-token-1" }),
        body: JSON.stringify({
          name: "EU Central Frankfurt",
          slug: "eu-central-frankfurt",
          description: "German edge nodes",
          region: "eu-central-fra",
          wireguardCidr: "10.202.0.0/24",
          wireguardListenPort: 51822,
          wireguardMtu: 1420,
        }),
      }),
    );
    expect(renderHtml(mounted.tree)).toContain("EU Central Frankfurt");
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.createdNotice);

    // 2. Edit cluster_default (nodeCount = 2 -> CIDR locked, defaultNodePoolId filtered to active+dedicated in cluster_default)
    const editClusterItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.editCluster,
    );
    (editClusterItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const editCidr = els(mounted.tree).find((e) => e.type === Input && e.props.id === "cluster-cidr")!;
    expect(editCidr.props.disabled).toBe(true);
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.cidrLockedHint);

    const defaultPoolSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "cluster-default-pool",
    )!;
    const poolOptionsHtml = renderHtml(defaultPoolSelect);
    expect(poolOptionsHtml).toContain(en.admin.hosts.clusters.defaultPoolNone);
    expect(poolOptionsHtml).toContain("Dedicated Active");
    expect(poolOptionsHtml).not.toContain("Shared Active");
    expect(poolOptionsHtml).not.toContain("Dedicated Draining");
    expect(poolOptionsHtml).not.toContain("Paris Dedicated");

    const editName = els(mounted.tree).find((e) => e.type === Input && e.props.id === "cluster-name")!;
    (editName.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "Primary EU Milan Updated" },
    });
    const editRegion = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "cluster-region",
    )!;
    (editRegion.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "eu-south-1" },
    });
    mounted.render();

    const editForm = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "cluster-form")!;
    await (editForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const patchCall = fetchMock.mock.calls.find(
      (call) => call[0] === "/api/admin/nodes/clusters/cluster_default" && call[1]?.method === "PATCH",
    )!;
    const patchBody = JSON.parse(patchCall[1]!.body as string) as Record<string, unknown>;
    expect(patchBody.name).toBe("Primary EU Milan Updated");
    expect(patchBody.wireguardCidr).toBeUndefined();
    expect("defaultNodePoolId" in patchBody).toBe(false);
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.updatedNotice);

    // 3. Delete cluster_fr_paris -> first attempt blocked by cluster_has_nodes, second succeeds
    const deleteItemsAfter = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.deleteCluster,
    );
    (deleteItemsAfter[0]!.props.onSelect as () => void)();
    mounted.render();

    const confirmDeleteBtn = els(mounted.tree).find(
      (e) =>
        e.type === Button &&
        e.props.variant === "destructive" &&
        textOf(e) === en.admin.hosts.clusters.deleteConfirm,
    )!;
    await (confirmDeleteBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    const blockedHtml = renderHtml(mounted.tree);
    expect(blockedHtml).toContain(en.admin.hosts.errors.cluster_has_nodes);
    expect(blockedHtml).toContain("RESOURCE_LOCKED");

    const confirmDeleteRetry = els(mounted.tree).find(
      (e) =>
        e.type === Button &&
        e.props.variant === "destructive" &&
        textOf(e) === en.admin.hosts.clusters.deleteConfirm,
    )!;
    await (confirmDeleteRetry.props.onClick as () => Promise<void>)();
    mounted.render();

    const deleteCall = fetchMock.mock.calls.find(
      (call) => call[0] === "/api/admin/nodes/clusters/cluster_fr_paris" && call[1]?.method === "DELETE",
    )!;
    expect(deleteCall[1]?.body).toBeUndefined();
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.deletedNotice);
    expect(renderHtml(mounted.tree)).not.toContain("EU West Paris");
  });

  it("manages fault domains: filters by cluster, creates, edits, and deletes with blocker handling", async () => {
    const createdFd: FaultDomainDto = {
      id: "fd_hetzner_fsn",
      clusterId: "cluster_default",
      name: "Hetzner Falkenstein",
      slug: "hetzner-falkenstein",
      providerLabel: "Hetzner",
      createdAt: NOW,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/nodes/fault-domains" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: createdFd }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/nodes/fault-domains/fd_se_milan" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({ data: { ...FD_MILAN, name: "ServerEasy Milan DC2", providerLabel: "ServerEasy IT" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/nodes/fault-domains/fd_ovh_paris" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ data: { deleted: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(ClustersPanel, baseProps, en);

    const filterSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "fault-domain-cluster-filter",
    )!;
    (filterSelect.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "cluster_fr_paris" },
    });
    mounted.render();

    const filteredHtml = renderHtml(mounted.tree);
    expect(filteredHtml).toContain("OVH Paris");
    expect(filteredHtml).not.toContain("ServerEasy Milan");

    const filterSelectReset = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "fault-domain-cluster-filter",
    )!;
    (filterSelectReset.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "" },
    });
    mounted.render();

    const deleteFdItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.deleteFd,
    );
    expect(deleteFdItems).toHaveLength(2);

    const createFdBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.hosts.clusters.createFd),
    )!;
    (createFdBtn.props.onClick as () => void)();
    mounted.render();

    const fdName = els(mounted.tree).find((e) => e.type === Input && e.props.id === "fd-name")!;
    (fdName.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "Hetzner Falkenstein" },
    });
    const fdProvider = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "fd-provider",
    )!;
    (fdProvider.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "Hetzner" },
    });
    mounted.render();

    const fdForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "fault-domain-form",
    )!;
    await (fdForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/nodes/fault-domains",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          clusterId: "cluster_default",
          name: "Hetzner Falkenstein",
          slug: "hetzner-falkenstein",
          providerLabel: "Hetzner",
        }),
      }),
    );
    expect(renderHtml(mounted.tree)).toContain("Hetzner Falkenstein");
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.fdCreatedNotice);

    const editFdItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.editFd,
    );
    (editFdItems[1]!.props.onSelect as () => void)();
    mounted.render();

    const editFdName = els(mounted.tree).find((e) => e.type === Input && e.props.id === "fd-name")!;
    (editFdName.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "ServerEasy Milan DC2" },
    });
    const editFdProvider = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "fd-provider",
    )!;
    (editFdProvider.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "ServerEasy IT" },
    });
    mounted.render();

    const editFdForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "fault-domain-form",
    )!;
    await (editFdForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();
    expect(renderHtml(mounted.tree)).toContain("ServerEasy Milan DC2");

    const deleteFdItemsAfter = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.clusters.deleteFd,
    );
    (deleteFdItemsAfter[1]!.props.onSelect as () => void)();
    mounted.render();

    const confirmFdDelete = els(mounted.tree).find(
      (e) =>
        e.type === Button &&
        e.props.variant === "destructive" &&
        textOf(e) === en.admin.hosts.clusters.fdDeleteConfirm,
    )!;
    await (confirmFdDelete.props.onClick as () => Promise<void>)();
    mounted.render();
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.clusters.fdDeletedNotice);
    expect(renderHtml(mounted.tree)).not.toContain("OVH Paris");
  });

  it("renders LoadError instead of empty state when cluster or fault domain reads fail", () => {
    const html = renderHtml(
      createElement(ClustersPanel, {
        ...baseProps,
        initialClusters: [],
        initialFaultDomains: [],
        clustersReadFailed: true,
        faultDomainsReadFailed: true,
      }),
    );
    expect(html).toContain(en.shell.loadErrorTitle);
    expect(html).not.toContain(en.admin.hosts.clusters.empty);
    expect(html).not.toContain(en.admin.hosts.clusters.faultDomainsEmpty);
  });
});

describe("HostTopologyDrawer, AssignHostToPoolDialog, DeleteHostDialog, ManualCleanupNotice, and HostDetailManagementControls", () => {
  it("HostTopologyDrawer omits privateIpv4 on public-direct, uses fieldset/legend, wires aria-describedby errors, and enforces role/NAT guards", async () => {
    // 1. Public-direct host with existing privateIpv4 must NOT send privateIpv4: null
    const publicFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/hosts/host_cp/topology" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ data: HOST_CONTROL_PLANE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", publicFetch);

    const cpMount = mountWithHooks(
      HostTopologyDrawer,
      {
        host: HOST_CONTROL_PLANE,
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-cp",
        clusters: [CLUSTER_DEFAULT, CLUSTER_EMPTY],
        faultDomains: [FD_DEFAULT, FD_MILAN, FD_PARIS],
      },
      en,
    );
    const cpHtml = renderHtml(cpMount.tree);
    expect(cpHtml).toContain(en.admin.hosts.hostActions.controlPlaneRoleHint);
    expect(cpHtml).toContain("<fieldset");
    expect(cpHtml).toContain(`<legend class="text-label font-medium text-text-2">${en.admin.hosts.hostActions.rolesLabel}</legend>`);

    const cpForm = els(cpMount.tree).find((e) => e.type === "form" && e.props.id === "host-topology-form")!;
    await (cpForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    const cpPatchBody = JSON.parse(publicFetch.mock.calls[0]![1]!.body as string) as Record<
      string,
      unknown
    >;
    expect(cpPatchBody.networkExposure).toBe("public-direct");
    expect("privateIpv4" in cpPatchBody).toBe(false);

    // 2. Remote node: API error wires aria-describedby; NAT-outbound blocks edge; switching sends privateIpv4
    const onSaved = vi.fn();
    const onOpenChange = vi.fn();
    let failFirst = true;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/hosts/host_worker_1/topology" && init?.method === "PATCH") {
        if (failFirst) {
          failFirst = false;
          return new Response(
            JSON.stringify({
              error: {
                code: "VALIDATION_ERROR",
                message: "Validation failed",
                details: [{ field: "wireguardEndpoint", reason: "wireguard_endpoint_invalid" }],
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              ...HOST_REMOTE_ONLINE,
              clusterId: "cluster_fr_paris",
              faultDomainId: "fd_ovh_paris",
              nodeRoles: ["worker"],
              networkExposure: "nat-outbound",
              privateIpv4: "10.0.1.99",
              publicIpv4: null,
              wireguardEndpoint: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      HostTopologyDrawer,
      {
        host: HOST_REMOTE_ONLINE,
        open: true,
        onOpenChange,
        csrfToken: "csrf-topo",
        clusters: [CLUSTER_DEFAULT, CLUSTER_EMPTY],
        faultDomains: [FD_DEFAULT, FD_MILAN, FD_PARIS],
        onSaved,
      },
      en,
    );

    const form1 = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "host-topology-form")!;
    await (form1.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const wgInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "host-topology-wg-endpoint",
    )!;
    expect(wgInput.props["aria-invalid"]).toBe(true);
    expect(String(wgInput.props["aria-describedby"])).toContain("host-topology-wg-endpoint-error");
    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.errors.wireguard_endpoint_invalid);

    const clusterSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "host-topology-cluster",
    )!;
    (clusterSelect.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "cluster_fr_paris" },
    });
    mounted.render();
    const fdSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "host-topology-fd",
    )!;
    expect(fdSelect.props.value).toBe("fd_ovh_paris");

    const exposureSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "host-topology-exposure",
    )!;
    (exposureSelect.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "nat-outbound" },
    });
    mounted.render();

    expect(renderHtml(mounted.tree)).toContain(en.admin.hosts.hostActions.natEdgeGuardHint);
    const submitBlocked = els(mounted.tree).find(
      (e) => e.type === Button && e.props.type === "submit",
    )!;
    expect(submitBlocked.props.disabled).toBe(true);

    const edgeChip = els(mounted.tree).find(
      (e) => e.type === ChipToggle && textOf(e) === en.admin.hosts.roles.edge,
    )!;
    (edgeChip.props.onToggle as () => void)();
    mounted.render();

    const privateIpInput = els(mounted.tree).find(
      (e) => e.type === Input && e.props.id === "host-topology-private-ip",
    )!;
    (privateIpInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "10.0.1.99" },
    });
    mounted.render();

    // Parent re-rendering with fresh clusters/faultDomains array identities MUST NOT wipe form edits
    mounted.setProps({
      host: HOST_REMOTE_ONLINE,
      open: true,
      onOpenChange,
      csrfToken: "csrf-topo",
      clusters: [{ ...CLUSTER_DEFAULT }, { ...CLUSTER_EMPTY }],
      faultDomains: [{ ...FD_DEFAULT }, { ...FD_MILAN }, { ...FD_PARIS }],
      onSaved,
    });
    mounted.render();
    mounted.render();

    const form2 = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "host-topology-form")!;
    await (form2.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/hosts/host_worker_1/topology",
      expect.objectContaining({
        method: "PATCH",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-topo" }),
        body: JSON.stringify({
          clusterId: "cluster_fr_paris",
          faultDomainId: "fd_ovh_paris",
          nodeRoles: ["worker"],
          networkExposure: "nat-outbound",
          privateIpv4: "10.0.1.99",
          publicIpv4: null,
          wireguardEndpoint: null,
        }),
      }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(router.refresh).toHaveBeenCalled();
  });

  it("HostsTablePanel exposes Assign to pool in RowActions, disables cross-cluster pools, submits POST /api/admin/node-pools/:poolId/nodes, and refreshes on success", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/node-pools/pool_ded_active/nodes" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ data: { ...HOST_REMOTE_ONLINE, nodePoolId: "pool_ded_active" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      HostsTablePanel,
      {
        csrfToken: "csrf-assign",
        initialHosts: [HOST_CONTROL_PLANE, HOST_REMOTE_ONLINE],
        clusters: [CLUSTER_DEFAULT, CLUSTER_EMPTY],
        faultDomains: [FD_DEFAULT, FD_MILAN, FD_PARIS],
        pools: [POOL_DED_ACTIVE, POOL_SHARED_ACTIVE, POOL_DED_DRAINING, POOL_OTHER_CLUSTER],
      },
      en,
    );

    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.hostActions.assignToPool,
    );
    expect(assignItems).toHaveLength(2);
    (assignItems[1]!.props.onSelect as () => void)();
    mounted.render();

    const assignDialogHtml = renderHtml(mounted.tree);
    expect(assignDialogHtml).toContain(
      en.admin.hosts.hostActions.assignPoolTitle.replace("{name}", HOST_REMOTE_ONLINE.name),
    );
    expect(assignDialogHtml).toContain("Dedicated Active");
    expect(assignDialogHtml).toContain("Shared Active");
    expect(assignDialogHtml).toMatch(/<option[^>]*value="pool_paris_ded"[^>]*disabled/);
    expect(assignDialogHtml).not.toContain("Dedicated Draining");

    const assignDialogEl = els(mounted.tree).find((e) => e.type === AssignHostToPoolDialog)!;
    const assignDialogMount = mountWithHooks(
      AssignHostToPoolDialog,
      assignDialogEl.props as unknown as Parameters<typeof AssignHostToPoolDialog>[0],
      en,
    );
    const assignForm = els(assignDialogMount.tree).find(
      (e) => e.type === "form" && e.props.id === "host-assign-pool-form",
    )!;
    await (assignForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/node-pools/pool_ded_active/nodes",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-assign",
          "Idempotency-Key": expect.any(String),
        }),
        body: JSON.stringify({ hostId: HOST_REMOTE_ONLINE.id }),
      }),
    );
    expect(router.refresh).toHaveBeenCalledTimes(1);

    // Edge cases: host without clusterId & host with no compatible pools show placeholder instead of incompatible pool
    const noClusterHtml = renderHtml(
      createElement(AssignHostToPoolDialog, {
        host: { ...HOST_REMOTE_ONLINE, clusterId: undefined },
        pools: [POOL_OTHER_CLUSTER],
        clusters: [CLUSTER_EMPTY],
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-assign",
      }),
    );
    expect(noClusterHtml).toContain(en.admin.hosts.hostActions.assignPoolNoCluster);
    expect(noClusterHtml).toContain(en.admin.hosts.hostActions.assignPoolPlaceholder);

    const noCompatibleHtml = renderHtml(
      createElement(AssignHostToPoolDialog, {
        host: HOST_REMOTE_ONLINE,
        pools: [POOL_OTHER_CLUSTER],
        clusters: [CLUSTER_DEFAULT, CLUSTER_EMPTY],
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-assign",
      }),
    );
    expect(noCompatibleHtml).toContain(en.admin.hosts.hostActions.assignPoolNoCompatible);
    expect(noCompatibleHtml).toContain(en.admin.hosts.hostActions.assignPoolPlaceholder);
  });

  it("DeleteHostDialog guards local-uds, defaults cleanupRemote by tunnel reachability, never calls router.refresh directly, and ManualCleanupNotice follows DESIGN.md Toolbar & Copy rules", async () => {
    const localMount = mountWithHooks(
      DeleteHostDialog,
      {
        host: HOST_CONTROL_PLANE,
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-del",
      },
      en,
    );
    const localConfirm = els(localMount.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    expect(localConfirm.props.disabled).toBe(true);
    expect(renderHtml(localMount.tree)).toContain(en.admin.hosts.hostActions.deleteControlPlaneHint);

    const deleteResult: DeleteHostResultDto = {
      hostId: "host_worker_1",
      deleted: true,
      remoteCleanupAttempted: true,
      remoteCleanupStatus: "scheduled",
      remoteCleanupMessage: "Decommission command accepted by host agent",
      wireguardReconciled: true,
      manualCleanupCommand: "sudo hp-node-decommission --purge",
    };

    let failDelete = true;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/hosts/host_worker_1" && init?.method === "DELETE") {
        if (failDelete) {
          failDelete = false;
          return new Response(
            JSON.stringify({
              error: {
                code: "RESOURCE_LOCKED",
                details: [{ reason: "host_has_active_workloads", message: "2 active sites" }],
              },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: deleteResult }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/hosts/host_worker_off" && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({
            data: {
              ...deleteResult,
              hostId: "host_worker_off",
              remoteCleanupAttempted: false,
              remoteCleanupStatus: "skipped_offline",
              remoteCleanupMessage: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onDeleted = vi.fn();
    const onlineMount = mountWithHooks(
      DeleteHostDialog,
      {
        host: HOST_REMOTE_ONLINE,
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-del",
        onDeleted,
      },
      en,
    );
    const cleanupToggle = els(onlineMount.tree).find((e) => e.type === ToggleSwitch)!;
    expect(cleanupToggle.props.checked).toBe(true);

    const confirmOnline1 = els(onlineMount.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    await (confirmOnline1.props.onClick as () => Promise<void>)();
    onlineMount.render();
    expect(renderHtml(onlineMount.tree)).toContain(en.admin.hosts.errors.host_has_active_workloads);

    const confirmOnline2 = els(onlineMount.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    await (confirmOnline2.props.onClick as () => Promise<void>)();
    onlineMount.render();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/hosts/host_worker_1",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ cleanupRemote: true }),
      }),
    );
    expect(onDeleted).toHaveBeenCalledWith(deleteResult);
    expect(router.refresh).not.toHaveBeenCalled();

    const offlineMount = mountWithHooks(
      DeleteHostDialog,
      {
        host: HOST_REMOTE_OFFLINE,
        open: true,
        onOpenChange: vi.fn(),
        csrfToken: "csrf-del",
      },
      en,
    );
    expect(renderHtml(offlineMount.tree)).toContain(en.admin.hosts.hostActions.offlineCleanupNote);
    const confirmOffline = els(offlineMount.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    await (confirmOffline.props.onClick as () => Promise<void>)();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/hosts/host_worker_off",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ cleanupRemote: false }),
      }),
    );

    // ManualCleanupNotice: default-size Copy button inside Toolbar, constant label, separate role="status" line
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onDismiss = vi.fn();
    const noticeMount = mountWithHooks(
      ManualCleanupNotice,
      { result: deleteResult, onDismiss },
      itMsgs,
    );

    const toolbar = els(noticeMount.tree).find((e) => e.type === Toolbar)!;
    expect(toolbar).toBeDefined();
    const copyBtn = els(toolbar).find(
      (e) => e.type === Button && textOf(e).includes(itMsgs.admin.hosts.hostActions.copyCommand),
    )!;
    expect(copyBtn.props.size).toBeUndefined();

    await (copyBtn.props.onClick as () => Promise<void>)();
    noticeMount.render();
    expect(writeText).toHaveBeenCalledWith("sudo hp-node-decommission --purge");

    const afterCopyHtml = renderHtml(noticeMount.tree, itMsgs);
    // Button label remains constant ("Copia comando"), while status span announces "Copiato"
    const copyBtnAfter = els(noticeMount.tree).find(
      (e) => e.type === Button && textOf(e).includes(itMsgs.admin.hosts.hostActions.copyCommand),
    )!;
    expect(copyBtnAfter).toBeDefined();
    expect(afterCopyHtml).toContain(`role="status"`);
    expect(afterCopyHtml).toContain(itMsgs.admin.hosts.hostActions.copied);

    // Clipboard failure shows copyUnavailable in status span
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
    });
    await (copyBtnAfter.props.onClick as () => Promise<void>)();
    noticeMount.render();
    expect(renderHtml(noticeMount.tree, itMsgs)).toContain(
      itMsgs.admin.hosts.hostActions.copyUnavailable,
    );

    const dismissBtn = els(noticeMount.tree).find(
      (e) => e.type === Button && textOf(e).includes(itMsgs.admin.hosts.hostActions.dismiss),
    )!;
    (dismissBtn.props.onClick as () => void)();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("HostDetailManagementControls keeps ManualCleanupNotice mounted (NO router.refresh) after real DeleteHostDialog flow, uses border-down/30 on danger panel, and omits duplicate Facts", async () => {
    const deleteResult: DeleteHostResultDto = {
      hostId: HOST_REMOTE_ONLINE.id,
      deleted: true,
      remoteCleanupAttempted: true,
      remoteCleanupStatus: "scheduled",
      remoteCleanupMessage: null,
      wireguardReconciled: true,
      manualCleanupCommand: "sudo hp-node-decommission --force",
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api/admin/hosts/${HOST_REMOTE_ONLINE.id}` && init?.method === "DELETE") {
        return new Response(JSON.stringify({ data: deleteResult }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const cpControlsHtml = renderHtml(
      createElement(HostDetailManagementControls, {
        host: HOST_CONTROL_PLANE,
        csrfToken: "csrf-det",
        clusters: [CLUSTER_DEFAULT],
        faultDomains: [FD_DEFAULT],
      }),
    );
    expect(cpControlsHtml).toContain(en.admin.host.editTopologyButton);
    expect(cpControlsHtml).toContain(en.admin.host.dangerControlPlaneNote);
    expect(cpControlsHtml).toContain("border-down/30");
    // HostDrainPanel renders the Hosted sites fact; topology and danger panels omit duplicate configuration Facts.
    expect(cpControlsHtml.split(en.admin.hosts.drain.title)[0]).not.toContain("<dl");
    expect(cpControlsHtml.split(en.admin.host.dangerTitle)[1]).not.toContain("<dl");

    const mounted = mountWithHooks(
      HostDetailManagementControls,
      {
        host: HOST_REMOTE_ONLINE,
        csrfToken: "csrf-det",
        clusters: [CLUSTER_DEFAULT],
        faultDomains: [FD_MILAN],
      },
      en,
    );

    const dangerPanel = els(mounted.tree).find(
      (e) => e.type === Panel && e.props.title === en.admin.host.dangerTitle,
    )!;
    expect(dangerPanel.props.className).toBe("border-down/30");

    // Open DeleteHostDialog by clicking the destructive Remove server button
    const removeBtn = els(mounted.tree).find(
      (e) =>
        e.type === Button &&
        e.props.variant === "destructive" &&
        textOf(e).includes(en.admin.host.removeNodeButton),
    )!;
    (removeBtn.props.onClick as () => void)();
    mounted.render();

    // Drive the real DeleteHostDialog mounted as child with its exact props
    const dialogEl = els(mounted.tree).find((e) => e.type === DeleteHostDialog)!;
    const dialogMount = mountWithHooks(
      DeleteHostDialog,
      dialogEl.props as unknown as Parameters<typeof DeleteHostDialog>[0],
      en,
    );
    const confirmBtn = els(dialogMount.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    await (confirmBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(router.refresh).not.toHaveBeenCalled();
    const afterDeleteHtml = renderHtml(mounted.tree);
    expect(afterDeleteHtml).toContain("sudo hp-node-decommission --force");
    expect(afterDeleteHtml).toContain('href="/admin/hosts"');
  });

  it("HostsTablePanel refreshes router and surfaces ManualCleanupNotice after host deletion", () => {
    const mounted = mountWithHooks(
      HostsTablePanel,
      {
        csrfToken: "csrf-table",
        initialHosts: [HOST_CONTROL_PLANE, HOST_REMOTE_ONLINE],
        clusters: [CLUSTER_DEFAULT],
        faultDomains: [FD_DEFAULT, FD_MILAN],
        pools: [POOL_DED_ACTIVE],
      },
      en,
    );

    const deleteDialog = els(mounted.tree).find((e) => e.type === DeleteHostDialog)!;
    (deleteDialog.props.onDeleted as (result: DeleteHostResultDto) => void)({
      hostId: HOST_REMOTE_ONLINE.id,
      deleted: true,
      remoteCleanupAttempted: true,
      remoteCleanupStatus: "scheduled",
      remoteCleanupMessage: null,
      wireguardReconciled: true,
      manualCleanupCommand: "sudo hp-node-decommission --worker",
    });
    mounted.render();

    expect(router.refresh).toHaveBeenCalledTimes(1);
    const html = renderHtml(mounted.tree);
    expect(html).toContain("Control Plane");
    expect(html).not.toContain("Worker Milan 01");
    expect(html).toContain("sudo hp-node-decommission --worker");
    expect(html).toContain(en.admin.hosts.hostActions.deletedNotice);
  });
});
