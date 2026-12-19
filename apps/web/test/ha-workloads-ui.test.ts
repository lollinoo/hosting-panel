import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MANAGED_SERVICE_KINDS,
  MANAGED_SERVICE_STATUSES,
  WORKLOAD_REPLICA_STATUSES,
  type AppStackDetailDto,
  type ManagedServiceDto,
  type WorkloadManagedServiceBindingDto,
  type WorkloadReplicaDto,
} from "@hosting-panel/contracts";

const fetchUpstream = vi.hoisted(() => vi.fn());
const getSessionFromRequest = vi.hoisted(() => vi.fn());
const getServerSession = vi.hoisted(() => vi.fn());
const mockCustomerContext = vi.hoisted(() => vi.fn());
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
vi.mock("@/app/(customer)/sites/data", () => ({
  getCustomerContext: () => mockCustomerContext(),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => mockLocale.current }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => router,
  usePathname: () => "/apps/stk_a1/settings",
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

import * as managedServicesRoute from "@/app/api/bff/orgs/[orgId]/managed-services/route";
import * as rotateCredsRoute from "@/app/api/bff/orgs/[orgId]/managed-services/[serviceId]/rotate-credentials/route";
import * as stackReplicasRoute from "@/app/api/bff/orgs/[orgId]/app-stacks/[stackId]/replicas/route";
import * as stackHaRoute from "@/app/api/bff/orgs/[orgId]/app-stacks/[stackId]/ha/route";
import * as stackManagedServicesRoute from "@/app/api/bff/orgs/[orgId]/app-stacks/[stackId]/managed-services/route";
import AppStackDataPage from "@/app/(customer)/apps/[stackId]/data/page";
import AppStackSettingsPage from "@/app/(customer)/apps/[stackId]/settings/page";
import { WorkloadHaPanel, REPLICA_STATUS_TONE } from "@/components/app-stacks/workload-ha-panel";
import { ManagedServicesPanel, MANAGED_SERVICE_STATUS_TONE } from "@/components/app-stacks/managed-services-panel";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActions, RowActionsItem, returnFocusToRowActions } from "@/components/ui/row-actions";
import { StatusPill, TONES } from "@/components/ui/status-pill";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-17T18:45:00.000Z";
const ORG = "org_1";
const STACK = "stk_a1";
const SERVICE_ID = "msvc_1";

const REPLICAS: WorkloadReplicaDto[] = [
  {
    id: "rep_0",
    stackId: STACK,
    organizationId: ORG,
    hostId: "host_1",
    hostname: "worker-eu-1.example.test",
    faultDomainId: "fd_hetzner",
    replicaIndex: 0,
    role: "primary",
    status: "running",
    fencingEpoch: 4,
    wireguardIp: "10.200.0.11",
    publishedPort: 8080,
    leaseExpiresAt: NOW,
    lastSeenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: "rep_1",
    stackId: STACK,
    organizationId: ORG,
    hostId: "host_2",
    hostname: "worker-eu-2.example.test",
    faultDomainId: "fd_ovh",
    replicaIndex: 1,
    role: "active",
    status: "degraded",
    fencingEpoch: 4,
    wireguardIp: "10.200.0.12",
    publishedPort: 8081,
    leaseExpiresAt: NOW,
    lastSeenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: "rep_2",
    stackId: STACK,
    organizationId: ORG,
    hostId: "host_3",
    hostname: "worker-eu-3.example.test",
    faultDomainId: null,
    replicaIndex: 2,
    role: "standby",
    status: "fenced",
    fencingEpoch: 3,
    wireguardIp: null,
    publishedPort: null,
    leaseExpiresAt: null,
    lastSeenAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const MANAGED_SERVICES: ManagedServiceDto[] = [
  {
    id: "msvc_pg",
    organizationId: ORG,
    clusterId: "cluster_default",
    nodePoolId: "pool_data",
    kind: "postgres-ha",
    mode: "managed",
    name: "orders-pg",
    haTier: "active-active",
    status: "ready",
    endpointHost: "pg-orders.internal",
    endpointPort: 5432,
    fencingEpoch: 2,
    credentialVersion: 3,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: "msvc_mdb",
    organizationId: ORG,
    clusterId: "cluster_default",
    nodePoolId: null,
    kind: "mariadb-ha",
    mode: "managed",
    name: "cms-mariadb",
    haTier: "warm-failover",
    status: "degraded",
    endpointHost: "mdb-cms.internal",
    endpointPort: 3306,
    fencingEpoch: 1,
    credentialVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: "msvc_s3",
    organizationId: ORG,
    clusterId: "cluster_default",
    nodePoolId: "pool_data",
    kind: "s3-ha",
    mode: "managed",
    name: "media-s3",
    haTier: "active-active",
    status: "provisioning",
    endpointHost: "s3-media.internal",
    endpointPort: 9000,
    fencingEpoch: 1,
    credentialVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: "msvc_vk",
    organizationId: ORG,
    clusterId: "cluster_default",
    nodePoolId: null,
    kind: "valkey-ha",
    mode: "managed",
    name: "sessions-cache",
    haTier: "single",
    status: "stopped",
    endpointHost: "vk-sessions.internal",
    endpointPort: 6379,
    fencingEpoch: 1,
    credentialVersion: 2,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const BINDINGS: WorkloadManagedServiceBindingDto[] = [
  {
    id: "bind_1",
    stackId: STACK,
    managedServiceId: "msvc_pg",
    managedServiceName: "orders-pg",
    managedServiceKind: "postgres-ha",
    organizationId: ORG,
    envPrefix: "PG_MAIN",
    credentialVersion: 3,
    createdAt: NOW,
  },
];

const STACK_DETAIL: AppStackDetailDto = {
  id: STACK,
  name: "team-notes",
  status: "running",
  templateId: "atpl_notes",
  templateName: "Notes",
  templateVersionNumber: 1,
  templateVersionId: "atv_notes_1",
  installed: { revisionNumber: 1, templateVersionNumber: 1 },
  componentCount: 1,
  unhealthyCount: 0,
  primaryHostname: "notes.example.test",
  createdAt: NOW,
  updatedAt: NOW,
  activeOperationId: null,
  platformWork: null,
  allowedActions: ["stack.stop", "stack.restart"],
  outcomeUnknown: false,
  olderSettings: false,
  isDatabase: false,
  readsAddress: false,
  can: { update: true, control: true },
  revisionNumber: 1,
  components: [
    {
      key: "web",
      health: "healthy",
      healthObservedAt: NOW,
      dependsOn: [],
      ingress: true,
      cpuMilli: 500,
      memoryBytes: String(256 * 1024 * 1024),
    },
  ],
  parameters: [],
  secretParameters: [],
  volumes: [],
  ingress: [{ componentKey: "web", port: 8080 }],
  pathTargets: [{ componentKey: "web", port: 8080 }],
  routesPending: false,
  cpuMilli: 500,
  memoryBytes: String(256 * 1024 * 1024),
  upgrade: null,
  rollback: null,
};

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

const renderHtml = (m: typeof en, node: ReactNode) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));

describe("Wave 4.4 BFF proxy routes for HA workloads & managed services", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionFromRequest.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enforces session (401), CSRF/Origin (403), and path segments (400) across all 5 BFF routes", async () => {
    getSessionFromRequest.mockResolvedValueOnce(null);
    const unauth = await managedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services", "GET"),
      { params: Promise.resolve({ orgId: ORG }) },
    );
    expect(unauth.status).toBe(401);

    const badOrigin = await stackHaRoute.PUT(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/ha", "PUT", {
        headers: { Origin: "https://evil.example" },
        body: { haTier: "single", desiredReplicas: 1, nodePoolId: "pool_1" },
      }),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(badOrigin.status).toBe(403);

    const badCsrf = await rotateCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_1/rotate-credentials", "POST", {
        headers: { "X-CSRF-Token": "wrong" },
        body: {},
      }),
      { params: Promise.resolve({ orgId: ORG, serviceId: SERVICE_ID }) },
    );
    expect(badCsrf.status).toBe(403);

    const badSegment = await stackReplicasRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/bad/replicas", "GET"),
      { params: Promise.resolve({ orgId: ORG, stackId: "../etc" }) },
    );
    expect(badSegment.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("validates request bodies with contracts schemas before forwarding and forwards happy paths with Idempotency-Key", async () => {
    // 1. GET /managed-services
    fetchUpstream.mockResolvedValueOnce(ok(MANAGED_SERVICES));
    const listRes = await managedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services", "GET"),
      { params: Promise.resolve({ orgId: ORG }) },
    );
    expect(listRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(`v1/organizations/${ORG}/managed-services`, expect.objectContaining({ method: "GET", accessToken: "tok" }));

    // 2. POST /managed-services invalid vs valid
    const badCreate = await managedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services", "POST", {
        body: { clusterId: "cluster_1", kind: "postgres-ha", name: "INVALID_NAME" },
      }),
      { params: Promise.resolve({ orgId: ORG }) },
    );
    expect(badCreate.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce(ok(MANAGED_SERVICES[0], 201));
    const goodCreate = await managedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services", "POST", {
        headers: { "Idempotency-Key": "k-create-1" },
        body: { clusterId: "cluster_default", kind: "postgres-ha", name: "orders-pg", haTier: "active-active" },
      }),
      { params: Promise.resolve({ orgId: ORG }) },
    );
    expect(goodCreate.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      `v1/organizations/${ORG}/managed-services`,
      expect.objectContaining({ method: "POST", idempotencyKey: "k-create-1" }),
    );

    // 3. POST /managed-services/:serviceId/rotate-credentials
    const badRotate = await rotateCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_1/rotate-credentials", "POST", {
        body: { unexpected: true },
      }),
      { params: Promise.resolve({ orgId: ORG, serviceId: SERVICE_ID }) },
    );
    expect(badRotate.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce(ok({ ...MANAGED_SERVICES[0], credentialVersion: 4 }));
    const goodRotate = await rotateCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_1/rotate-credentials", "POST", {
        headers: { "Idempotency-Key": "k-rot-1" },
        body: {},
      }),
      { params: Promise.resolve({ orgId: ORG, serviceId: SERVICE_ID }) },
    );
    expect(goodRotate.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      `v1/organizations/${ORG}/managed-services/${SERVICE_ID}/rotate-credentials`,
      expect.objectContaining({ method: "POST", idempotencyKey: "k-rot-1" }),
    );

    // 4. GET /app-stacks/:stackId/replicas
    fetchUpstream.mockResolvedValueOnce(ok(REPLICAS));
    const replicasRes = await stackReplicasRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/replicas", "GET"),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(replicasRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      `v1/organizations/${ORG}/app-stacks/${STACK}/replicas`,
      expect.objectContaining({ method: "GET" }),
    );

    // 5. PUT /app-stacks/:stackId/ha
    const badHa = await stackHaRoute.PUT(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/ha", "PUT", {
        body: { haTier: "active-active", desiredReplicas: 0, nodePoolId: "" },
      }),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(badHa.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce(ok({ haTier: "active-active", desiredReplicas: 2 }));
    const goodHa = await stackHaRoute.PUT(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/ha", "PUT", {
        headers: { "Idempotency-Key": "k-ha-1" },
        body: { haTier: "active-active", desiredReplicas: 2, nodePoolId: "pool_1", requireDistinctFaultDomains: true },
      }),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(goodHa.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      `v1/organizations/${ORG}/app-stacks/${STACK}/ha`,
      expect.objectContaining({ method: "PUT", idempotencyKey: "k-ha-1" }),
    );

    // 6. GET & POST /app-stacks/:stackId/managed-services
    fetchUpstream.mockResolvedValueOnce(ok(BINDINGS));
    const getBindingsRes = await stackManagedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/managed-services", "GET"),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(getBindingsRes.status).toBe(200);

    const badBind = await stackManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/managed-services", "POST", {
        body: { managedServiceId: "msvc_pg", envPrefix: "bad-prefix" },
      }),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(badBind.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce(ok(BINDINGS[0], 201));
    const goodBind = await stackManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/app-stacks/stk_a1/managed-services", "POST", {
        headers: { "Idempotency-Key": "k-bind-1" },
        body: { managedServiceId: "msvc_pg", envPrefix: "PG_MAIN" },
      }),
      { params: Promise.resolve({ orgId: ORG, stackId: STACK }) },
    );
    expect(goodBind.status).toBe(201);
  });

  it("redacts forbidden secret keys in BFF responses", async () => {
    fetchUpstream.mockResolvedValueOnce(
      ok([{ ...MANAGED_SERVICES[0], password: "secret-leak", ciphertextBase64: "cipher-leak" }]),
    );
    const res = await managedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services", "GET"),
      { params: Promise.resolve({ orgId: ORG }) },
    );
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain("secret-leak");
    expect(body).not.toContain("cipher-leak");
  });
});

describe("WorkloadHaPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    router.refresh.mockReset();
  });

  it("maps every WorkloadReplicaStatus to a valid StatusPill tone", () => {
    expect(Object.keys(REPLICA_STATUS_TONE).sort()).toEqual([...WORKLOAD_REPLICA_STATUSES].sort());
    for (const tone of Object.values(REPLICA_STATUS_TONE)) expect(TONES).toContain(tone);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders HA Tier Tag, Fencing Epoch, and Replicas table with responsive columns in %s", (_locale, m) => {
    const h = renderHtml(
      m,
      createElement(WorkloadHaPanel, {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialHaTier: "active-active",
        initialDesiredReplicas: 3,
        initialFencingEpoch: 4,
        initialNodePoolId: "pool_eu",
        initialReplicas: REPLICAS,
      }),
    );

    expect(h).toContain(m.apps.detail.section.ha);
    expect(h).toContain(m.apps.ha.tiers["active-active"]);
    expect(h).toContain("font-mono");
    expect(h).toContain("#0");
    expect(h).toContain("worker-eu-1.example.test");
    expect(h).toContain("fd_hetzner");
    expect(h).toContain(m.apps.ha.roles.primary);
    expect(h).toContain(m.apps.ha.statuses.running);
    expect(h).toContain(m.apps.ha.statuses.degraded);
    expect(h).toContain(m.apps.ha.statuses.fenced);
    expect(h).toContain("hidden sm:table-cell");
    expect(h).toContain("hidden md:table-cell");
    expect(h).not.toContain("ADR-");
  });

  it("renders <LoadError> on failed read instead of <EmptyState>, and <EmptyState> when replicas are empty", () => {
    const failed = renderHtml(
      en,
      createElement(WorkloadHaPanel, {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialReplicas: [],
        readFailed: true,
      }),
    );
    expect(failed).toContain(en.shell.loadErrorTitle);
    expect(failed).not.toContain(en.apps.ha.emptyTitle);

    const empty = renderHtml(
      en,
      createElement(WorkloadHaPanel, {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialReplicas: [],
        readFailed: false,
      }),
    );
    expect(empty).toContain(en.apps.ha.emptyTitle);
    expect(empty).not.toContain(en.shell.loadErrorTitle);
  });

  it("opens Configure availability Drawer, shows active-active guidance Alert, and submits PUT /ha", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ data: { haTier: "active-active", desiredReplicas: 2, fencingEpoch: 5, nodePoolId: "pool_eu" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const hook = mountWithHooks(
      WorkloadHaPanel,
      {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialHaTier: "single",
        initialDesiredReplicas: 1,
        initialFencingEpoch: 4,
        initialNodePoolId: "pool_eu",
        initialReplicas: [REPLICAS[0]!],
      },
      en,
    );

    const configureBtn = els(hook.tree).find((e) => e.type === Button && textOf(e).includes(en.apps.ha.configure));
    expect(configureBtn).toBeDefined();
    (configureBtn!.props.onClick as () => void)();
    hook.render();

    const tierSelect = els(hook.tree).find((e) => e.type === NativeSelect);
    expect(tierSelect).toBeDefined();
    (tierSelect!.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "active-active" } });
    hook.render();

    const guidanceAlerts = els(hook.tree).filter((e) => e.type === Alert && e.props.variant === "warn");
    expect(guidanceAlerts).toHaveLength(1);
    const drawerMarkup = renderHtml(en, hook.tree);
    expect(drawerMarkup).toContain(en.apps.ha.activeActiveGuideBody);
    expect(drawerMarkup).not.toContain("ADR-");

    const form = els(hook.tree).find((e) => e.type === "form");
    expect(form).toBeDefined();
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    hook.render();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bff/orgs/${ORG}/app-stacks/${STACK}/ha`);
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("csrf");
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBeTruthy();
    expect(JSON.parse(String(init.body))).toMatchObject({
      haTier: "active-active",
      desiredReplicas: 2,
      nodePoolId: "pool_eu",
      requireDistinctFaultDomains: true,
    });
    expect(router.refresh).toHaveBeenCalledTimes(1);
    const afterMarkup = renderHtml(en, hook.tree);
    expect(afterMarkup).toContain(en.apps.ha.tiers["active-active"]);
    expect(afterMarkup).toContain("5");
  });
});

describe("ManagedServicesPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    router.refresh.mockReset();
  });

  it("maps every ManagedServiceStatus to a valid StatusPill tone", () => {
    expect(Object.keys(MANAGED_SERVICE_STATUS_TONE).sort()).toEqual([...MANAGED_SERVICE_STATUSES].sort());
    for (const tone of Object.values(MANAGED_SERVICE_STATUS_TONE)) expect(TONES).toContain(tone);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders all 4 service kinds, endpoint, credentialVersion, StatusPill, and bound tags in %s", (_locale, m) => {
    const h = renderHtml(
      m,
      createElement(ManagedServicesPanel, {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialServices: MANAGED_SERVICES,
        initialBindings: BINDINGS,
      }),
    );

    for (const kind of MANAGED_SERVICE_KINDS) {
      expect(h).toContain(m.apps.managedServices.kinds[kind]);
    }
    expect(h).toContain("PostgreSQL HA");
    expect(h).toContain("MariaDB HA");
    expect(h).toContain("S3 HA");
    expect(h).toContain("Valkey HA");
    expect(h).toContain("pg-orders.internal:5432");
    expect(h).toContain("v3");
    expect(h).toContain("PG_MAIN");
    expect(h).toContain("hidden sm:table-cell");
    expect(h).toContain("hidden md:table-cell");
    expect(h).toContain(m.apps.managedServices.provision);
  });

  it("omits the actions column when there are no services or updates are disabled, and renders <LoadError> on read failure", () => {
    const empty = renderHtml(
      en,
      createElement(ManagedServicesPanel, {
        orgId: ORG,
        csrfToken: "csrf",
        initialServices: [],
      }),
    );
    expect(empty).toContain(en.apps.managedServices.emptyTitle);
    expect(empty).not.toContain(en.apps.managedServices.colActions);

    const readOnly = renderHtml(
      en,
      createElement(ManagedServicesPanel, {
        orgId: ORG,
        csrfToken: "csrf",
        initialServices: MANAGED_SERVICES,
        canUpdate: false,
      }),
    );
    expect(readOnly).not.toContain(en.apps.managedServices.colActions);
    expect(readOnly).not.toContain(en.apps.managedServices.provision);

    const failed = renderHtml(
      en,
      createElement(ManagedServicesPanel, {
        orgId: ORG,
        csrfToken: "csrf",
        initialServices: [],
        readFailed: true,
      }),
    );
    expect(failed).toContain(en.shell.loadErrorTitle);
    expect(failed).not.toContain(en.apps.managedServices.emptyTitle);
  });

  it("provisions a Managed Service via the Drawer and rotates credentials via RowActions", async () => {
    const createdDto: ManagedServiceDto = {
      id: "msvc_new",
      organizationId: ORG,
      clusterId: "cluster_default",
      nodePoolId: null,
      kind: "valkey-ha",
      mode: "managed",
      name: "valkey-cache",
      haTier: "warm-failover",
      status: "ready",
      endpointHost: "vk-edge.internal",
      endpointPort: 6379,
      fencingEpoch: 1,
      credentialVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/rotate-credentials")) {
        return new Response(JSON.stringify({ data: { ...MANAGED_SERVICES[0], credentialVersion: 4 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: createdDto }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = mountWithHooks(
      ManagedServicesPanel,
      {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialServices: [MANAGED_SERVICES[0]!],
        initialBindings: BINDINGS,
      },
      en,
    );

    // 1. Open Provision Drawer and submit
    const provisionBtn = els(hook.tree).find((e) => e.type === Button && textOf(e).includes(en.apps.managedServices.provision));
    expect(provisionBtn).toBeDefined();
    (provisionBtn!.props.onClick as () => void)();
    hook.render();

    const nameInput = els(hook.tree).find((e) => typeof e.props.id === "string" && e.props.id.endsWith("-name"));
    expect(nameInput).toBeDefined();
    (nameInput!.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "valkey-cache" } });
    hook.render();

    const form = els(hook.tree).find((e) => e.type === "form");
    expect(form).toBeDefined();
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    hook.render();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bff/orgs/${ORG}/managed-services`);
    expect(renderHtml(en, hook.tree)).toContain("valkey-cache");

    // 2. Trigger Rotate credentials from RowActionsItem -> confirm Dialog
    const rotateItem = els(hook.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.apps.managedServices.rotateCredentials),
    );
    expect(rotateItem).toBeDefined();
    (rotateItem!.props.onSelect as () => void)();
    hook.render();

    const confirmBtn = els(hook.tree).find(
      (e) => e.type === Button && textOf(e) === en.apps.managedServices.rotateConfirm,
    );
    expect(confirmBtn).toBeDefined();
    await (confirmBtn!.props.onClick as () => Promise<void>)();
    hook.render();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe(`/api/bff/orgs/${ORG}/managed-services/${MANAGED_SERVICES[0]!.id}/rotate-credentials`);
    const afterRotate = renderHtml(en, hook.tree);
    expect(afterRotate).toContain("v4");
    expect(returnFocusToRowActions).toBeTypeOf("function");
    expect(els(hook.tree).some((e) => e.type === RowActions)).toBe(true);
    expect(els(hook.tree).some((e) => e.type === StatusPill)).toBe(true);
  });

  it("binds an unbound Managed Service to an application stack via RowActions and maps stale CSRF / policy denials safely", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith(`/app-stacks/${STACK}/managed-services`)) {
        return new Response(
          JSON.stringify({
            data: {
              ...BINDINGS[0],
              managedServiceId: MANAGED_SERVICES[1]!.id,
              managedServiceName: MANAGED_SERVICES[1]!.name,
              managedServiceKind: MANAGED_SERVICES[1]!.kind,
              envPrefix: "DB_MAIN",
            },
          }),
          {
            status: 201,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: "PERMISSION_DENIED", details: [{ reason: "csrf_token_stale" }] } }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = mountWithHooks(
      ManagedServicesPanel,
      {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialServices: [MANAGED_SERVICES[1]!],
        initialBindings: [],
      },
      en,
    );

    const bindItem = els(hook.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.apps.managedServices.bindToApp),
    );
    expect(bindItem).toBeDefined();
    (bindItem!.props.onSelect as () => void)();
    hook.render();

    const bindForm = els(hook.tree).filter((e) => e.type === "form")[1];
    expect(bindForm).toBeDefined();
    await (bindForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    hook.render();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/bff/orgs/${ORG}/app-stacks/${STACK}/managed-services`);
    expect(renderHtml(en, hook.tree)).toContain("DB_MAIN");

    // Stale CSRF token triggers reload guidance in WorkloadHaPanel
    const haHook = mountWithHooks(
      WorkloadHaPanel,
      {
        orgId: ORG,
        stackId: STACK,
        csrfToken: "csrf",
        initialHaTier: "single",
        initialDesiredReplicas: 1,
        initialFencingEpoch: 1,
        initialNodePoolId: "pool_eu",
        initialReplicas: [REPLICAS[0]!],
      },
      en,
    );
    const configureBtn = els(haHook.tree).find((e) => e.type === Button && textOf(e).includes(en.apps.ha.configure));
    (configureBtn!.props.onClick as () => void)();
    haHook.render();
    const haForm = els(haHook.tree).find((e) => e.type === "form");
    await (haForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    haHook.render();
    expect(renderHtml(en, haHook.tree)).toContain(en.errors.csrfStale);
  });
});

describe("Customer app settings and data page integration & DESIGN.md compliance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocale.current = "en";
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    mockCustomerContext.mockResolvedValue({
      session: { csrfToken: "csrf", user: { name: "Owner", isServerAdmin: false } },
      orgId: ORG,
      loadError: false,
      capabilities: { applicationStacksAvailable: true },
      support: null,
    });
  });

  it("mounts WorkloadHaPanel on settings/page.tsx and ManagedServicesPanel on data/page.tsx, rendering <LoadError> on failure", async () => {
    fetchUpstream.mockImplementation(async (p: string) => {
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}`) return ok(STACK_DETAIL);
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/replicas`) return ok(REPLICAS);
      if (p === `v1/organizations/${ORG}/managed-services`) return ok(MANAGED_SERVICES);
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/managed-services`) return ok(BINDINGS);
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/backups`) {
        return ok({ backups: [], unavailableReason: "no_data", kept: { manual: 5, preRestore: 2 } });
      }
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/backup-schedule`) {
        return ok({ enabled: false, lastSkip: null, canChange: true });
      }
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/links`) {
        return ok({ role: "application", acceptsLinks: true, limit: 3, links: [], candidates: [] });
      }
      return { ok: false, status: 404, error: { error: { code: "NOT_FOUND" } } };
    });

    const settingsHtml = renderHtml(en, await AppStackSettingsPage({ params: Promise.resolve({ stackId: STACK }) }));
    expect(settingsHtml).toContain(en.apps.detail.section.ha);
    expect(settingsHtml).toContain("worker-eu-1.example.test");
    expect(settingsHtml).toContain(en.apps.detail.section.danger);

    const dataHtml = renderHtml(en, await AppStackDataPage({ params: Promise.resolve({ stackId: STACK }) }));
    expect(dataHtml).toContain(en.apps.detail.section.managedServices);
    expect(dataHtml).toContain("orders-pg");
    expect(dataHtml).toContain("PostgreSQL HA");

    // Failed reads render <LoadError> instead of empty state
    fetchUpstream.mockImplementation(async (p: string) => {
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}`) return ok(STACK_DETAIL);
      return { ok: false, status: 500, error: { error: { code: "INTERNAL_ERROR" } } };
    });

    const failedSettingsHtml = renderHtml(en, await AppStackSettingsPage({ params: Promise.resolve({ stackId: STACK }) }));
    expect(failedSettingsHtml).toContain(en.shell.loadErrorTitle);
    expect(failedSettingsHtml).not.toContain(en.apps.ha.emptyTitle);

    const failedDataHtml = renderHtml(en, await AppStackDataPage({ params: Promise.resolve({ stackId: STACK }) }));
    expect(failedDataHtml).toContain(en.shell.loadErrorTitle);
    expect(failedDataHtml).not.toContain(en.apps.managedServices.emptyTitle);

    // SSR populates HA tier, desiredReplicas, fencingEpoch, and nodePoolId directly from AppStackDetailDto
    fetchUpstream.mockImplementation(async (p: string) => {
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}`) {
        return ok({
          ...STACK_DETAIL,
          haTier: "active-active",
          desiredReplicas: 2,
          fencingEpoch: 4,
          nodePoolId: "pool_eu",
        } satisfies AppStackDetailDto);
      }
      if (p === `v1/organizations/${ORG}/app-stacks/${STACK}/replicas`) return ok(REPLICAS);
      return { ok: false, status: 404, error: { error: { code: "NOT_FOUND" } } };
    });
    const haSettingsHtml = renderHtml(en, await AppStackSettingsPage({ params: Promise.resolve({ stackId: STACK }) }));
    expect(haSettingsHtml).toContain(en.apps.ha.tiers["active-active"]);
    expect(haSettingsHtml).toContain("pool_eu");
  });

  it("documents WorkloadHaPanel and ManagedServicesPanel in DESIGN.md and keeps ADR numbers out of customer copy", () => {
    const design = readFileSync(resolve(__dirname, "../../../DESIGN.md"), "utf8");
    expect(design).toContain("WorkloadHaPanel");
    expect(design).toContain("ManagedServicesPanel");
    expect(JSON.stringify([en.apps.ha, itMsgs.apps.ha, en.apps.managedServices, itMsgs.apps.managedServices])).not.toMatch(/ADR-/);
  });
});
