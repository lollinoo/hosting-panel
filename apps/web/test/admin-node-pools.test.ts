import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SHARED_READINESS_GATE_KEYS,
  type ClusterDto,
  type HostDto,
  type NodePoolDto,
  type SharedReadinessReport,
} from "@hosting-panel/contracts";

const fetchUpstream = vi.fn();
const getSessionFromRequest = vi.fn();
const getServerSession = vi.fn();
const mockLocale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...args: unknown[]) => getSessionFromRequest(...args),
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => mockLocale.current }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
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
        ? h("section", { "data-testid": "drawer" }, h("h2", null, title), description ? h("p", null, description) : null, children)
        : null,
  };
});
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const part = (tag: string) => ({ children }: { children?: ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? children : null),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import * as nodePoolsRoute from "@/app/api/admin/node-pools/route";
import * as poolNodesRoute from "@/app/api/admin/node-pools/[poolId]/nodes/route";
import * as poolAllocationsRoute from "@/app/api/admin/node-pools/[poolId]/allocations/route";
import * as sharedReadinessRoute from "@/app/api/admin/hosts/[hostId]/shared-readiness/route";
import AdminHostsPage from "@/app/admin/hosts/page";
import AdminHostDetailPage from "@/app/admin/hosts/[hostId]/page";
import { NodePoolsPanel, resolvePoolErrorText } from "@/components/admin/node-pools-panel";
import { SharedReadinessPanel } from "@/components/admin/shared-readiness-panel";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActionsItem } from "@/components/ui/row-actions";
import { ToggleSwitch } from "@/components/ui/switch";
import { TabsContent } from "@/components/ui/tabs";
import { fetchServerNodePools, fetchServerNodePoolsResult } from "@/lib/server-api";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-17T16:00:00.000Z";

const CLUSTER: ClusterDto = {
  id: "cluster_default",
  name: "Primary Cluster",
  slug: "default",
  wireguardCidr: "10.200.0.0/24",
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_DEDICATED: NodePoolDto = {
  id: "pool_default",
  clusterId: "cluster_default",
  name: "Default Dedicated",
  slug: "default-dedicated",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  nodeCount: 2,
  sharedReadyNodeCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_SHARED: NodePoolDto = {
  id: "pool_shared_eu",
  clusterId: "cluster_default",
  name: "Shared EU Milan",
  slug: "shared-eu-milan",
  isolationPolicy: "shared",
  dedicatedOrganizationId: null,
  allowCustomCompose: false,
  status: "active",
  nodeCount: 1,
  sharedReadyNodeCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
};

const HOST_1: HostDto = {
  id: "host_1",
  name: "Worker Node 1",
  hostname: "worker-1.example.test",
  ipv4Address: "192.0.2.10",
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
  nodePoolId: "pool_default",
};

function makeReadiness(ready: boolean): SharedReadinessReport {
  return {
    ready,
    checkedAt: NOW,
    diskQuotaBackend: ready ? "xfs-pquota" : "none",
    gates: {
      diskQuota: ready
        ? { passed: true, detail: "XFS project quotas (pquota) active on Docker data-root filesystem" }
        : {
            passed: false,
            detail: "Filesystem ext4 on Docker data-root filesystem lacks XFS pquota or ZFS refquota",
            remediation: "Mount Docker data root on XFS with pquota/prjquota or ZFS dataset.",
          },
      cgroupV2: {
        passed: true,
        detail: "cgroup v2 unified hierarchy active with cpu, memory, io, and pids controllers",
      },
      usernsAndHardening: ready
        ? { passed: true, detail: "Docker userns-remap and nftables baseline hardening active" }
        : {
            passed: false,
            detail: "Docker daemon userns-remap is not enabled",
            remediation: 'Configure "userns-remap": "default" in Docker daemon config and restart Docker.',
          },
      isolatedNetworks: {
        passed: true,
        detail: "Docker Engine runtime reachable for per-workload isolated 172.16.0.0/16 networks",
      },
      catalogOnlyPolicy: {
        passed: true,
        detail: "Shared pools enforce catalog-only approved templates (custom Compose disabled)",
      },
    },
  };
}

function makeRequest(
  url: string,
  method: string,
  over: { headers?: Record<string, string>; body?: unknown } = {},
) {
  return new Request(url, {
    method,
    headers: {
      Host: "localhost:3000",
      Origin: "http://localhost:3000",
      "X-CSRF-Token": "csrf",
      ...(over.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...over.headers,
    },
    body: over.body === undefined ? undefined : JSON.stringify(over.body),
  });
}

const ok = (data: unknown, status = 200) => ({ ok: true, status, data: { data } });

beforeEach(() => {
  fetchUpstream.mockReset();
  getSessionFromRequest.mockReset();
  getServerSession.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
  mockLocale.current = "en";
  getSessionFromRequest.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf", user: { id: "usr_admin" } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("admin node pools & shared-readiness BFF proxy routes", () => {
  it("GET and POST /api/admin/node-pools enforce auth, CSRF, query/schema validation, and catalog-only shared policy", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([POOL_DEDICATED, POOL_SHARED]));
    const listRes = await nodePoolsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/node-pools?clusterId=cluster_default", "GET"),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toContain("no-store");
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/node-pools?clusterId=cluster_default",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    fetchUpstream.mockClear();
    const badQuery = await nodePoolsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/node-pools?clusterId=bad/seg", "GET"),
    );
    expect(badQuery.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    // Missing session -> 401
    getSessionFromRequest.mockResolvedValueOnce(null);
    expect((await nodePoolsRoute.GET(makeRequest("http://localhost:3000/api/admin/node-pools", "GET"))).status).toBe(401);

    // Valid POST
    const createBody = {
      clusterId: "cluster_default",
      name: "Shared EU Milan",
      slug: "shared-eu-milan",
      isolationPolicy: "shared",
      allowCustomCompose: false,
    };
    fetchUpstream.mockResolvedValueOnce(ok(POOL_SHARED, 201));
    const postRes = await nodePoolsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools", "POST", {
        headers: { "Idempotency-Key": "idem-pool-1" },
        body: createBody,
      }),
    );
    expect(postRes.status).toBe(201);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/node-pools",
      expect.objectContaining({ method: "POST", accessToken: "tok", idempotencyKey: "idem-pool-1", body: createBody }),
    );

    // Rejects shared pool with allowCustomCompose: true before upstream
    fetchUpstream.mockClear();
    const illegalCompose = await nodePoolsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools", "POST", {
        body: { ...createBody, allowCustomCompose: true },
      }),
    );
    expect(illegalCompose.status).toBe(400);
    expect(await illegalCompose.text()).toContain("VALIDATION_ERROR");
    expect(fetchUpstream).not.toHaveBeenCalled();

    // CSRF + foreign Origin -> 403
    expect(
      (
        await nodePoolsRoute.POST(
          makeRequest("http://localhost:3000/api/admin/node-pools", "POST", {
            headers: { "X-CSRF-Token": "stale" },
            body: createBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await nodePoolsRoute.POST(
          makeRequest("http://localhost:3000/api/admin/node-pools", "POST", {
            headers: { Origin: "https://evil.example" },
            body: createBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("POST /api/admin/node-pools/:poolId/nodes validates segment, CSRF, body, and passes through 409 SHARED_MODE_GATED", async () => {
    getSessionFromRequest.mockClear();
    const badPool = await poolNodesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/bad/nodes", "POST", { body: { hostId: "host_1" } }),
      { params: Promise.resolve({ poolId: "../evil" }) },
    );
    expect(badPool.status).toBe(400);
    expect(getSessionFromRequest).not.toHaveBeenCalled();

    const csrfFail = await poolNodesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/nodes", "POST", {
        headers: { "X-CSRF-Token": "wrong" },
        body: { hostId: "host_1" },
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(csrfFail.status).toBe(403);

    fetchUpstream.mockClear();
    const badBody = await poolNodesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/nodes", "POST", {
        body: { hostId: "" },
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(badBody.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: {
        error: {
          code: "SHARED_MODE_GATED",
          message: "Shared mode gated; failing readiness gates: diskQuota, usernsAndHardening",
          details: [],
        },
      },
    });
    const gatedRes = await poolNodesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/nodes", "POST", {
        headers: { "Idempotency-Key": "idem-assign-1" },
        body: { hostId: "host_1" },
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(gatedRes.status).toBe(409);
    expect(await gatedRes.text()).toContain("SHARED_MODE_GATED");
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/node-pools/pool_shared_eu/nodes",
      expect.objectContaining({ method: "POST", accessToken: "tok", idempotencyKey: "idem-assign-1", body: { hostId: "host_1" } }),
    );
  });

  it("GET and POST /api/admin/node-pools/:poolId/allocations enforce path, CSRF, and schema validation", async () => {
    const badId = await poolAllocationsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/node-pools/bad/allocations", "GET"),
      { params: Promise.resolve({ poolId: "bad/id" }) },
    );
    expect(badId.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce(ok([]));
    const getRes = await poolAllocationsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/allocations", "GET"),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(getRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/node-pools/pool_shared_eu/allocations",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    const allocBody = {
      organizationId: "org_1",
      maxWorkloads: 10,
      maxReplicas: 20,
      maxCpuMilli: 4000,
      maxMemoryBytes: 4294967296,
      maxStorageBytes: 21474836480,
    };
    fetchUpstream.mockResolvedValueOnce(ok({ id: "alloc_1", ...allocBody, nodePoolId: "pool_shared_eu" }, 201));
    const postRes = await poolAllocationsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/allocations", "POST", {
        body: allocBody,
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(postRes.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/node-pools/pool_shared_eu/allocations",
      expect.objectContaining({ method: "POST", accessToken: "tok", body: allocBody }),
    );

    fetchUpstream.mockClear();
    const invalidAlloc = await poolAllocationsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/allocations", "POST", {
        body: { ...allocBody, maxCpuMilli: -1 },
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(invalidAlloc.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const csrfFail = await poolAllocationsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/node-pools/pool_shared_eu/allocations", "POST", {
        headers: { "X-CSRF-Token": "wrong" },
        body: allocBody,
      }),
      { params: Promise.resolve({ poolId: "pool_shared_eu" }) },
    );
    expect(csrfFail.status).toBe(403);
  });

  it("GET /api/admin/hosts/:hostId/shared-readiness validates hostId, auth, and forwards upstream", async () => {
    getSessionFromRequest.mockClear();
    const badHost = await sharedReadinessRoute.GET(
      makeRequest("http://localhost:3000/api/admin/hosts/bad/shared-readiness", "GET"),
      { params: Promise.resolve({ hostId: "../host" }) },
    );
    expect(badHost.status).toBe(400);
    expect(getSessionFromRequest).not.toHaveBeenCalled();

    getSessionFromRequest.mockResolvedValueOnce(null);
    const unauth = await sharedReadinessRoute.GET(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/shared-readiness", "GET"),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(unauth.status).toBe(401);

    const report = makeReadiness(true);
    fetchUpstream.mockResolvedValueOnce(ok(report));
    const getRes = await sharedReadinessRoute.GET(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/shared-readiness", "GET"),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(getRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/hosts/host_1/shared-readiness",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );
  });
});

describe("fetchServerNodePools helpers", () => {
  it("returns pools when available and falls back gracefully to [] when unavailable", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([POOL_DEDICATED]));
    await expect(fetchServerNodePools()).resolves.toEqual([POOL_DEDICATED]);

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 404, error: null });
    await expect(fetchServerNodePools()).resolves.toEqual([]);

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 503, error: null });
    await expect(fetchServerNodePoolsResult()).resolves.toEqual({ ok: false, outcome: "error", status: 503 });
  });
});

describe("NodePoolsPanel rendering and interactions", () => {
  const baseProps = {
    csrfToken: "csrf-123",
    initialPools: [POOL_DEDICATED, POOL_SHARED],
    initialClusters: [CLUSTER],
    hosts: [HOST_1],
  };

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders node pools on /admin/hosts in %s", async (lang, m) => {
    mockLocale.current = lang;
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/hosts") return ok([HOST_1]);
      if (path === "v1/clusters") return ok([CLUSTER]);
      if (path === "v1/fault-domains") return ok([]);
      if (path === "v1/nodes/enrollments") return ok([]);
      if (path === "v1/node-pools") return ok([POOL_DEDICATED, POOL_SHARED]);
      return { ok: false, status: 404, data: null, error: null };
    });

    const el = (await AdminHostsPage({
      searchParams: Promise.resolve({ tab: "pools" }),
    })) as ReactElement;
    const html = unescape(
      renderToStaticMarkup(createElement(I18nProvider, { locale: lang, messages: m, children: el })),
    );

    expect(html).toContain(m.admin.hosts.pools.title);
    expect(html).toContain(m.admin.hosts.pools.colCluster);
    expect(html).toContain("Primary Cluster");
    expect(html).toContain("Default Dedicated");
    expect(html).toContain("Shared EU Milan");
    expect(html).toContain(m.admin.hosts.pools.policies.dedicated);
    expect(html).toContain(m.admin.hosts.pools.policies.shared);
    expect(html).toContain(m.admin.hosts.pools.composeAllowed);
    expect(html).toContain(m.admin.hosts.pools.catalogOnly);
    expect(html).toContain(m.admin.hosts.pools.statuses.active);
    expect(html).toContain(m.admin.hosts.pools.nodesMany.replace("{n}", "2"));
    expect(html).toContain(m.admin.hosts.pools.readyOne.replace("{n}", "1"));

    // Operator i18n copy must not leak internal ADR numbers
    expect(JSON.stringify(m.admin.hosts.pools)).not.toContain("ADR-");
    expect(JSON.stringify(m.admin.host.sharedReadiness)).not.toContain("ADR-");
  });

  it("creates a shared pool (auto-disabling allowCustomCompose with catalog-only notice) and shows SHARED_MODE_GATED warn alert on blocked host admission", async () => {
    const createdSharedPool: NodePoolDto = {
      ...POOL_SHARED,
      id: "pool_shared_new",
      name: "Shared IT North",
      slug: "shared-it-north",
      nodeCount: 0,
      sharedReadyNodeCount: 0,
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/node-pools" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: createdSharedPool }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/node-pools/pool_shared_eu/nodes" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            error: {
              code: "SHARED_MODE_GATED",
              message: "Shared mode gated; failing readiness gates: diskQuota, usernsAndHardening",
              details: [
                {
                  field: "diskQuota",
                  message: "Filesystem ext4 lacks XFS pquota (Mount Docker data root on XFS)",
                  reason: "SHARED_READINESS_GATE_FAILED",
                },
                {
                  field: "usernsAndHardening",
                  message: "Docker daemon userns-remap is not enabled",
                  reason: "SHARED_READINESS_GATE_FAILED",
                },
              ],
            },
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(NodePoolsPanel, baseProps, en);

    // 1. Open "Create pool" drawer
    const createBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.hosts.pools.createPool),
    )!;
    (createBtn.props.onClick as () => void)();
    mounted.render();

    // Toggle custom compose on while policy is "dedicated"
    const composeSwitchBefore = els(mounted.tree).find((e) => e.type === ToggleSwitch)!;
    expect(composeSwitchBefore.props.disabled).toBe(false);
    expect(composeSwitchBefore.props.checked).toBe(false);
    expect(composeSwitchBefore.props.ariaDescribedBy).toBeUndefined();
    (composeSwitchBefore.props.onChange as (next: boolean) => void)(true);
    mounted.render();
    expect(els(mounted.tree).find((e) => e.type === ToggleSwitch)!.props.checked).toBe(true);

    // Switch isolation policy to "shared" -> allowCustomCompose automatically flips to false & disables switch with ariaDescribedBy notice
    const policySelect = els(mounted.tree).find((e) => e.type === NativeSelect && e.props.id === "node-pool-policy")!;
    (policySelect.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "shared" } });
    mounted.render();

    const composeSwitchShared = els(mounted.tree).find((e) => e.type === ToggleSwitch)!;
    expect(composeSwitchShared.props.checked).toBe(false);
    expect(composeSwitchShared.props.disabled).toBe(true);
    expect(composeSwitchShared.props.ariaDescribedBy).toBe("node-pool-shared-catalog-notice");

    const drawerHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(drawerHtml).toContain(en.admin.hosts.pools.sharedCatalogOnlyNotice);

    // Fill name -> auto slug -> submit
    const nameInput = els(mounted.tree).find((e) => e.props.id === "node-pool-name")!;
    (nameInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "Shared IT North" } });
    mounted.render();

    const createForm = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "node-pool-create-form")!;
    await (createForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/node-pools",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-123" }),
        body: JSON.stringify({
          clusterId: "cluster_default",
          name: "Shared IT North",
          slug: "shared-it-north",
          isolationPolicy: "shared",
          allowCustomCompose: false,
        }),
      }),
    );

    const afterCreateHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(afterCreateHtml).toContain("Shared IT North");
    expect(afterCreateHtml).toContain(en.admin.hosts.pools.createdNotice);

    // 2. Open "Assign host" from RowActions on the shared pool (second row: POOL_SHARED)
    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    expect(assignItems).toHaveLength(3);
    (assignItems[1]!.props.onSelect as () => void)();
    mounted.render();

    const assignForm = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "node-pool-assign-form")!;
    await (assignForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/node-pools/pool_shared_eu/nodes",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-123" }),
        body: JSON.stringify({ hostId: "host_1" }),
      }),
    );

    const warnAlerts = els(mounted.tree).filter((e) => e.type === Alert && e.props.variant === "warn");
    expect(warnAlerts).toHaveLength(1);
    const gatedHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(gatedHtml).toContain("SHARED_MODE_GATED");
    expect(gatedHtml).toContain(en.admin.host.sharedReadiness.gates.diskQuota.label);
    expect(gatedHtml).toContain("Filesystem ext4 lacks XFS pquota");
    expect(gatedHtml).toContain(en.admin.host.sharedReadiness.gates.usernsAndHardening.label);
    expect(gatedHtml).toContain(en.admin.hosts.pools.gatedSummary);
  });

  it("omits actions column when no hosts exist, suppresses empty state when read failed, and obeys DESIGN.md rules", () => {
    const noHostsHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(NodePoolsPanel, {
            ...baseProps,
            hosts: [],
          }),
        }),
      ),
    );
    expect(noHostsHtml).not.toContain(en.admin.hosts.colActions);
    expect(noHostsHtml).not.toContain("w-12 text-right");

    const readFailedHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(NodePoolsPanel, {
            ...baseProps,
            initialPools: [],
            poolsReadFailed: true,
          }),
        }),
      ),
    );
    expect(readFailedHtml).toContain(en.shell.loadErrorTitle);
    expect(readFailedHtml).not.toContain(en.admin.hosts.pools.empty);

    const src = readFileSync(resolve(__dirname, "../src/components/admin/node-pools-panel.tsx"), "utf-8");
    expect(src).toContain("NativeSelect");
    expect(src).toContain("RowActions");
    expect(src).toContain("resolveAdminApiError");
    expect(src).not.toContain('variant="warning"');
    expect(src).not.toContain("h-4 w-4");
    expect(src).not.toContain("forgetRowActionsOpener");
    expect(src).toContain("size-4");

    // DESIGN.md: max 3 columns below `sm` (colName, colStatus, actions); colCluster, colPolicy, colNodes hidden below sm/md
    const tableHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(NodePoolsPanel, baseProps),
        }),
      ),
    );
    expect(tableHtml).toMatch(/<th class="[^"]*hidden md:table-cell[^"]*">Cluster<\/th>/);
    expect(tableHtml).toMatch(/<th class="[^"]*hidden sm:table-cell[^"]*">Isolation<\/th>/);
    expect(tableHtml).toMatch(/<td class="[^"]*hidden sm:table-cell[^"]*">.*?Dedicated.*?<\/td>/);
    expect(tableHtml).toContain("Primary Cluster");
  });

  it("syncs pools with initialPools updates and updates source/target pool counts accurately on assign/re-assign", async () => {
    const readyHost: HostDto = {
      ...HOST_1,
      nodePoolId: "pool_default",
      sharedReadiness: makeReadiness(true),
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/node-pools/pool_shared_eu/nodes" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ data: { ...readyHost, nodePoolId: "pool_shared_eu" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/node-pools/pool_default/nodes" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ data: readyHost }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      NodePoolsPanel,
      {
        ...baseProps,
        hosts: [readyHost],
      },
      en,
    );

    // 1. Re-assigning readyHost to its current pool (pool_default) must NOT change counts
    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    (assignItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const samePoolForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "node-pool-assign-form",
    )!;
    await (samePoolForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const afterSameHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(afterSameHtml).toContain("2 nodes");
    expect(afterSameHtml).toContain("1 node");

    // 2. Moving readyHost from pool_default -> pool_shared_eu decrements pool_default (2->1 nodes, 1->0 ready)
    //    and increments pool_shared_eu (1->2 nodes, 1->2 ready)
    const assignItemsAfter = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    (assignItemsAfter[1]!.props.onSelect as () => void)();
    mounted.render();

    const moveForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "node-pool-assign-form",
    )!;
    await (moveForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const afterMoveHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(afterMoveHtml).toContain("0 shared-ready");
    expect(afterMoveHtml).toContain("2 shared-ready");
    expect(afterMoveHtml).toContain("1 node");
    expect(afterMoveHtml).toContain("2 nodes");

    // 3. Updating initialPools prop syncs local pools state via useEffect
    const refreshedPool: NodePoolDto = {
      ...POOL_DEDICATED,
      name: "Synced Pool Name",
    };
    mounted.setProps({
      ...baseProps,
      initialPools: [refreshedPool],
      hosts: [readyHost],
    });
    mounted.render();
    mounted.render();

    const syncedHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(syncedHtml).toContain("Synced Pool Name");
    expect(syncedHtml).not.toContain("Shared EU Milan");
  });

  it("resolves cluster_mismatch with localized copy and concrete cluster context instead of generic validation text", async () => {
    const mismatchPayload = {
      error: {
        code: "VALIDATION_ERROR",
        message: "Host belongs to cluster 'eu-west' and cannot be assigned to pool in cluster 'us-east'.",
        details: [
          {
            field: "hostId",
            reason: "cluster_mismatch",
            message: "Host belongs to cluster 'eu-west' and cannot be assigned to pool in cluster 'us-east'.",
          },
        ],
      },
    };

    for (const m of [en, itMsgs] as const) {
      const text = resolvePoolErrorText(m, mismatchPayload);
      expect(text).toContain(m.admin.hosts.errors.cluster_mismatch);
      expect(text).toContain("eu-west");
      expect(text).toContain("us-east");
      expect(text).not.toContain(m.errors.VALIDATION_ERROR);
    }

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(mismatchPayload), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(NodePoolsPanel, baseProps, en);
    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    (assignItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const assignForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "node-pool-assign-form",
    )!;
    await (assignForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    const hostSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-host",
    )!;
    expect(hostSelect.props["aria-invalid"]).toBe(true);

    const errorHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(errorHtml).toContain(en.admin.hosts.errors.cluster_mismatch);
    expect(errorHtml).toContain("eu-west");
    expect(errorHtml).toContain("us-east");
    expect(errorHtml).toContain("VALIDATION_ERROR");
    expect(errorHtml).not.toContain(en.errors.VALIDATION_ERROR);
  });

  it("renders the Cluster column and prevents cross-cluster assignment upfront in the Assign modal", () => {
    const clusterEu: ClusterDto = {
      id: "cluster_eu",
      name: "EU Frankfurt",
      slug: "eu-frankfurt",
      wireguardCidr: "10.201.0.0/24",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const clusterEmpty: ClusterDto = {
      id: "cluster_empty",
      name: "US East Empty",
      slug: "us-east-empty",
      wireguardCidr: "10.202.0.0/24",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const poolEu: NodePoolDto = {
      ...POOL_SHARED,
      id: "pool_eu",
      clusterId: "cluster_eu",
      name: "EU Shared",
      slug: "eu-shared",
    };
    const poolEmpty: NodePoolDto = {
      ...POOL_DEDICATED,
      id: "pool_empty",
      clusterId: "cluster_empty",
      name: "US Dedicated",
      slug: "us-dedicated",
      nodeCount: 0,
      sharedReadyNodeCount: 0,
    };
    const hostEu: HostDto = {
      ...HOST_1,
      id: "host_eu",
      name: "Worker EU",
      hostname: "worker-eu.example.test",
      clusterId: "cluster_eu",
      nodePoolId: "pool_eu",
    };

    const mounted = mountWithHooks(
      NodePoolsPanel,
      {
        csrfToken: "csrf-123",
        initialClusters: [CLUSTER, clusterEu, clusterEmpty],
        initialPools: [POOL_DEDICATED, poolEu, poolEmpty],
        hosts: [HOST_1, hostEu],
      },
      en,
    );

    const tableHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(tableHtml).toContain(en.admin.hosts.pools.colCluster);
    expect(tableHtml).toContain("Primary Cluster");
    expect(tableHtml).toContain("EU Frankfurt");
    expect(tableHtml).toContain("US East Empty");

    // Open Assign modal for POOL_DEDICATED (Primary Cluster)
    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    (assignItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const poolSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-pool",
    )!;
    const poolOptionTexts = els(poolSelect)
      .filter((e) => e.type === "option")
      .map((e) => textOf(e));
    expect(poolOptionTexts).toContain("Default Dedicated (Dedicated) — Primary Cluster");
    expect(poolOptionTexts).toContain("EU Shared (Shared) — EU Frankfurt");

    const hostSelectPrimary = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-host",
    )!;
    expect(hostSelectPrimary.props.value).toBe("host_1");
    const optgroupsPrimary = els(hostSelectPrimary).filter((e) => e.type === "optgroup");
    expect(optgroupsPrimary.map((g) => g.props.label)).toEqual([
      en.admin.hosts.pools.compatibleHostsHeading,
      en.admin.hosts.pools.incompatibleHostsHeading,
    ]);
    const incompatibleOptionsPrimary = els(optgroupsPrimary[1]!).filter((e) => e.type === "option");
    expect(incompatibleOptionsPrimary).toHaveLength(1);
    expect(incompatibleOptionsPrimary[0]!.props.disabled).toBe(true);
    expect(textOf(incompatibleOptionsPrimary[0]!)).toBe("Worker EU — EU Frankfurt");

    // Switch target pool to pool_eu -> auto-selects compatible host_eu and disables host_1
    (poolSelect.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "pool_eu" },
    });
    mounted.render();

    const hostSelectEu = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-host",
    )!;
    expect(hostSelectEu.props.value).toBe("host_eu");
    const optgroupsEu = els(hostSelectEu).filter((e) => e.type === "optgroup");
    const incompatibleOptionsEu = els(optgroupsEu[1]!).filter((e) => e.type === "option");
    expect(incompatibleOptionsEu[0]!.props.disabled).toBe(true);
    expect(textOf(incompatibleOptionsEu[0]!)).toBe("Worker Node 1 — Primary Cluster");

    // Switch target pool to pool_empty (0 compatible hosts) -> shows noCompatibleHosts alert and disables submit
    const poolSelectAfter = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-pool",
    )!;
    (poolSelectAfter.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "pool_empty" },
    });
    mounted.render();

    const hostSelectEmpty = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-host",
    )!;
    expect(hostSelectEmpty.props.disabled).toBe(true);
    expect(hostSelectEmpty.props.value).toBe("");
    const emptyPlaceholderOption = els(hostSelectEmpty).find(
      (e) => e.type === "option" && e.props.value === "",
    )!;
    expect(emptyPlaceholderOption.props.disabled).toBe(true);
    expect(textOf(emptyPlaceholderOption)).toBe(en.admin.hosts.pools.selectIncompatiblePlaceholder);

    const assignSubmitBtn = els(mounted.tree).find(
      (e) => e.type === Button && e.props.type === "submit" && textOf(e) === en.admin.hosts.pools.assignSubmit,
    )!;
    expect(assignSubmitBtn.props.disabled).toBe(true);

    const emptyHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(emptyHtml).toContain(en.admin.hosts.pools.noCompatibleHosts);
    expect(emptyHtml).toContain(en.admin.hosts.pools.selectIncompatiblePlaceholder);
  });

  it("always shows pool cluster name in single-cluster Assign modal, syncs deleted clusterId on refresh, and clears createError on input edit", async () => {
    const mounted = mountWithHooks(NodePoolsPanel, baseProps, en);

    // 1. Single-cluster deployment still renders pool cluster name in Assign dialog pool select
    const assignItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.pools.assignHost,
    );
    (assignItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const poolSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "node-pool-assign-pool",
    )!;
    const poolOptionTexts = els(poolSelect)
      .filter((e) => e.type === "option")
      .map((e) => textOf(e));
    expect(poolOptionTexts).toEqual([
      "Default Dedicated (Dedicated) — Primary Cluster",
      "Shared EU Milan (Shared) — Primary Cluster",
    ]);

    // 2. Open Create drawer, trigger client validation error, verify editing name clears createError & aria-invalid
    const createBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.hosts.pools.createPool),
    )!;
    (createBtn.props.onClick as () => void)();
    mounted.render();

    const createForm = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "node-pool-create-form",
    )!;
    await (createForm.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();
    expect(els(mounted.tree).find((e) => e.props.id === "node-pool-name")!.props["aria-invalid"]).toBe(true);

    const nameInput = els(mounted.tree).find((e) => e.props.id === "node-pool-name")!;
    (nameInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "Fresh Pool" },
    });
    mounted.render();
    expect(els(mounted.tree).find((e) => e.props.id === "node-pool-name")!.props["aria-invalid"]).toBe(false);

    // 3. Refresh initialClusters removing cluster_default -> clusterId updates to remaining cluster
    const replacementCluster: ClusterDto = {
      id: "cluster_new",
      name: "New Primary",
      slug: "new-primary",
      wireguardCidr: "10.205.0.0/24",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: { ...POOL_DEDICATED, id: "pool_fresh", clusterId: "cluster_new", name: "Fresh Pool", slug: "fresh-pool" },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    mounted.setProps({
      ...baseProps,
      initialClusters: [replacementCluster],
    });
    mounted.render();
    mounted.render();

    const createFormAfterRefresh = els(mounted.tree).find(
      (e) => e.type === "form" && e.props.id === "node-pool-create-form",
    )!;
    await (createFormAfterRefresh.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/node-pools",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"clusterId":"cluster_new"'),
      }),
    );
  });
});

describe("SharedReadinessPanel 5-gate diagnostics and live probe", () => {
  const findTab = (node: ReactNode, value: string): ReactNode | undefined => {
    if (Array.isArray(node)) {
      for (const n of node) {
        const found = findTab(n as ReactNode, value);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (!node || typeof node !== "object" || !("type" in (node as object))) return undefined;
    const el = node as ReactElement<{ value?: string; children?: ReactNode }>;
    if (el.type === TabsContent && el.props.value === value) return el.props.children;
    return findTab(el.props.children, value);
  };

  it("renders gated and ready states with all 5 gates and remediation guidance in both languages", () => {
    const gated = makeReadiness(false);
    const ready = makeReadiness(true);

    for (const [lang, m] of [
      ["en", en],
      ["it", itMsgs],
    ] as const) {
      const r = m.admin.host.sharedReadiness;
      const gatedHtml = unescape(
        renderToStaticMarkup(
          createElement(I18nProvider, {
            locale: lang,
            messages: m,
            children: createElement(SharedReadinessPanel, {
              hostId: "host_1",
              initialNodePoolId: "pool_default",
              initialReport: gated,
            }),
          }),
        ),
      );
      expect(gatedHtml).toContain("pool_default");
      expect(gatedHtml).toContain("none");
      expect(gatedHtml).toContain('data-tone="warn"');
      expect(gatedHtml).toContain(r.statuses.gated);
      for (const key of SHARED_READINESS_GATE_KEYS) {
        expect(gatedHtml).toContain(r.gates[key].label);
      }
      expect(gatedHtml).toContain("Mount Docker data root on XFS with pquota/prjquota");
      expect(gatedHtml).toContain('data-tone="down"');

      const readyHtml = unescape(
        renderToStaticMarkup(
          createElement(I18nProvider, {
            locale: lang,
            messages: m,
            children: createElement(SharedReadinessPanel, {
              hostId: "host_1",
              initialNodePoolId: "pool_shared_eu",
              initialReport: ready,
            }),
          }),
        ),
      );
      expect(readyHtml).toContain("pool_shared_eu");
      expect(readyHtml).toContain("xfs-pquota");
      expect(readyHtml).toContain('data-tone="ok"');
      expect(readyHtml).toContain(r.statuses.ready);
      expect(readyHtml).not.toContain('data-tone="down"');
    }
  });

  it("triggers live GET /api/admin/hosts/:hostId/shared-readiness probe on Check readiness click", async () => {
    const readyReport = makeReadiness(true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/hosts/host_1/shared-readiness" && init?.method === "GET") {
        return new Response(JSON.stringify({ data: readyReport }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      SharedReadinessPanel,
      {
        hostId: "host_1",
        initialNodePoolId: "pool_default",
        initialReport: makeReadiness(false),
      },
      en,
    );

    const checkBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.host.sharedReadiness.checkButton),
    )!;
    await (checkBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/hosts/host_1/shared-readiness",
      expect.objectContaining({ method: "GET" }),
    );
    const updatedHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(updatedHtml).toContain("xfs-pquota");
    expect(updatedHtml).toContain(en.admin.host.sharedReadiness.statuses.ready);
    expect(updatedHtml).not.toContain('data-tone="down"');
  });

  it("suppresses empty state when a live readiness probe fails with no prior report", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "HOST_AGENT_UNAVAILABLE" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      SharedReadinessPanel,
      {
        hostId: "host_1",
        initialNodePoolId: null,
        initialReport: null,
      },
      en,
    );

    const beforeHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(beforeHtml).toContain(en.admin.host.sharedReadiness.empty);

    const checkBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.host.sharedReadiness.checkButton),
    )!;
    await (checkBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    const afterErrorHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(afterErrorHtml).toContain(en.errors.generic);
    expect(afterErrorHtml).not.toContain(en.admin.host.sharedReadiness.empty);
    expect(afterErrorHtml).not.toMatch(/<div class="border-t"><\/div>/);
  });

  it("mounts SharedReadinessPanel on /admin/hosts/[hostId] boundaries tab with initial report", async () => {
    const ready = makeReadiness(true);
    fetchUpstream.mockImplementation(async (p: string) => {
      if (p === "v1/hosts/host_1") return ok({ ...HOST_1, sharedReadiness: ready, sharedReadinessCheckedAt: NOW });
      if (p === "v1/me") return ok({ platformCapabilities: { runtimeBackend: "linux-systemd" } });
      if (p === "v1/hosts/host_1/telemetry") return ok({ hostId: "host_1", runtimeBackend: "linux-systemd", telemetry: null, daemons: [] });
      if (p === "v1/hosts/host_1/allocations") return ok([]);
      if (p === "v1/clusters") return ok([CLUSTER]);
      return { ok: false, status: 404, data: null, error: null };
    });

    const pageTree = (await AdminHostDetailPage({ params: Promise.resolve({ hostId: "host_1" }) })) as ReactElement;
    const boundariesTree = findTab(pageTree, "boundaries") as ReactNode;
    const html = unescape(
      renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: boundariesTree })),
    );
    expect(html).toContain(en.admin.host.sharedReadiness.title);
    expect(html).toContain("pool_default");
    expect(html).toContain("xfs-pquota");
    expect(html).toContain(en.admin.host.sharedReadiness.statuses.ready);
  });
});
