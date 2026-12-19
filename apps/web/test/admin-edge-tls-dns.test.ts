import { Children, cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ClusterDto,
  DnsFailoverRecordDto,
  EdgeDnsFailoverStatusDto,
  EdgeDnsVerifyResultDto,
  EdgeTlsFleetStatusDto,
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
  useRouter: () => router,
  usePathname: () => "/admin/certificates",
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

import * as tlsStatusRoute from "@/app/api/admin/edge/tls-status/route";
import * as tlsSyncRoute from "@/app/api/admin/edge/tls-sync/route";
import * as dnsFailoverRoute from "@/app/api/admin/edge/dns-failover/route";
import * as dnsFailoverStatusRoute from "@/app/api/admin/edge/dns-failover/status/route";
import * as dnsFailoverRecordRoute from "@/app/api/admin/edge/dns-failover/[recordId]/route";
import * as dnsFailoverSyncRoute from "@/app/api/admin/edge/dns-failover/[recordId]/sync/route";
import * as dnsFailoverVerifyRoute from "@/app/api/admin/edge/dns-failover/[recordId]/verify/route";
import AdminCertificatesPage from "@/app/admin/certificates/page";
import { EdgeTlsFleetPanel } from "@/components/admin/edge-tls-fleet-panel";
import { EdgeDnsFailoverPanel } from "@/components/admin/edge-dns-failover-panel";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActionsItem, RowActionsSeparator } from "@/components/ui/row-actions";
import {
  fetchServerDnsFailoverRecordsResult,
  fetchServerDnsFailoverStatusResult,
  fetchServerEdgeTlsStatusResult,
} from "@/lib/server-api";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-17T18:00:00.000Z";

const CLUSTER: ClusterDto = {
  id: "cluster_default",
  name: "Primary Cluster",
  slug: "default",
  wireguardCidr: "10.200.0.0/24",
  createdAt: NOW,
  updatedAt: NOW,
};

const FLEET_CONVERGED: EdgeTlsFleetStatusDto = {
  desiredGeneration: 7,
  totalEdges: 2,
  convergedEdges: 2,
  allConverged: true,
  edges: [
    {
      hostId: "host_edge_1",
      hostname: "edge-eu-1.example.test",
      faultDomainId: "fd_hetzner",
      desiredGeneration: 7,
      confirmedGeneration: 7,
      converged: true,
      lastError: null,
      updatedAt: NOW,
    },
    {
      hostId: "host_edge_2",
      hostname: "edge-eu-2.example.test",
      faultDomainId: "fd_ovh",
      desiredGeneration: 7,
      confirmedGeneration: 7,
      converged: true,
      lastError: null,
      updatedAt: NOW,
    },
  ],
};

const FLEET_DIVERGED: EdgeTlsFleetStatusDto = {
  desiredGeneration: 8,
  totalEdges: 2,
  convergedEdges: 1,
  allConverged: false,
  edges: [
    {
      hostId: "host_edge_1",
      hostname: "edge-eu-1.example.test",
      faultDomainId: "fd_hetzner",
      desiredGeneration: 8,
      confirmedGeneration: 8,
      converged: true,
      lastError: null,
      updatedAt: NOW,
    },
    {
      hostId: "host_edge_2",
      hostname: "edge-eu-2.example.test",
      faultDomainId: "fd_ovh",
      desiredGeneration: 8,
      confirmedGeneration: 7,
      converged: false,
      lastError: "Edge tunnel timeout while pushing certificate bundle",
      updatedAt: NOW,
    },
  ],
};

const RECORD_MULTI_A: DnsFailoverRecordDto = {
  id: "dfr_multi_1",
  clusterId: "cluster_default",
  organizationId: "org_1",
  hostname: "app.example.com",
  mode: "managed-multi-a",
  ttlSeconds: 30,
  targetEdgeHostIds: ["host_edge_1", "host_edge_2"],
  activeIps: ["198.51.100.10", "203.0.113.20"],
  healthStatus: "healthy",
  healthyEdgeCount: 2,
  distinctFaultDomains: 2,
  slaLevel: "full-cross-provider-ha",
  slaNotice: "Full cross-provider Edge failover active across 2 fault domains.",
  lastSyncedAt: NOW,
  lastError: null,
  createdAt: NOW,
  updatedAt: NOW,
};

const RECORD_STATIC_A: DnsFailoverRecordDto = {
  id: "dfr_static_2",
  clusterId: "cluster_default",
  organizationId: "org_1",
  hostname: "legacy.example.com",
  mode: "static-single-a",
  ttlSeconds: 60,
  targetEdgeHostIds: ["host_edge_1"],
  activeIps: ["198.51.100.10"],
  healthStatus: "degraded",
  healthyEdgeCount: 1,
  distinctFaultDomains: 1,
  slaLevel: "worker-failover-only",
  slaNotice: "Worker failover works behind the Edge; cross-provider Edge failover requires delegated DNS or Multi-A.",
  lastSyncedAt: NOW,
  lastError: "Single fault domain only",
  createdAt: NOW,
  updatedAt: NOW,
};

const DNS_STATUS_LIVE: EdgeDnsFailoverStatusDto = {
  adapterMode: "live",
  provider: "cloudflare",
  supportedProviders: ["cloudflare", "hetzner", "ovh"],
  liveSyncReady: true,
  autoSyncEnabled: true,
  intervalMs: 20_000,
  lastReconcileAt: NOW,
  lastAutoSyncAt: NOW,
  lastAutoSyncError: null,
  recentEvents: [
    {
      timestamp: "2026-12-17T18:00:00.000Z",
      recordId: "dfr_multi_1",
      hostname: "app.example.com",
      outcome: "synced",
      previousIps: ["198.51.100.10"],
      activeIps: ["198.51.100.10", "203.0.113.20"],
      error: null,
    },
    {
      timestamp: "2026-12-17T17:59:40.000Z",
      recordId: "dfr_static_2",
      hostname: "legacy.example.com",
      outcome: "skipped-all-down",
      previousIps: ["198.51.100.10"],
      activeIps: [],
      error: "All target Edge hosts reported unhealthy.",
    },
    {
      timestamp: "2026-12-17T17:59:20.000Z",
      recordId: "dfr_err_3",
      hostname: "api.example.com",
      outcome: "error",
      previousIps: ["198.51.100.10"],
      activeIps: ["198.51.100.10"],
      error: "Provider API rate limited.",
    },
    {
      timestamp: "2026-12-17T17:59:00.000Z",
      recordId: "dfr_old_4",
      hostname: "hidden-oldest.example.com",
      outcome: "synced",
      previousIps: ["198.51.100.10"],
      activeIps: ["198.51.100.10"],
      error: null,
    },
  ],
};

const DNS_STATUS_UNCONFIGURED: EdgeDnsFailoverStatusDto = {
  adapterMode: "unconfigured",
  provider: null,
  supportedProviders: ["cloudflare", "hetzner", "ovh"],
  liveSyncReady: false,
  autoSyncEnabled: false,
  intervalMs: null,
  lastReconcileAt: null,
  lastAutoSyncAt: null,
  lastAutoSyncError: "No DNS provider configured.",
  recentEvents: [],
};

const DNS_STATUS_UNSUPPORTED: EdgeDnsFailoverStatusDto = {
  adapterMode: "unsupported-provider",
  provider: "ionos",
  supportedProviders: ["cloudflare", "hetzner", "ovh"],
  liveSyncReady: false,
  autoSyncEnabled: false,
  intervalMs: null,
  lastReconcileAt: null,
  lastAutoSyncAt: null,
  lastAutoSyncError: null,
  recentEvents: [],
};

const VERIFY_IN_SYNC: EdgeDnsVerifyResultDto = {
  recordId: "dfr_multi_1",
  hostname: "app.example.com",
  adapterMode: "live",
  status: "connected",
  provider: "cloudflare",
  verified: true,
  inSync: true,
  zoneName: "example.com",
  ttlSeconds: 30,
  plannedActiveIps: ["198.51.100.10", "203.0.113.20"],
  remoteIps: ["198.51.100.10", "203.0.113.20"],
  diff: {
    toCreate: [],
    toUpdate: [],
    toDelete: [],
    unchanged: ["198.51.100.10", "203.0.113.20"],
  },
  error: null,
};

const VERIFY_DRIFT: EdgeDnsVerifyResultDto = {
  recordId: "dfr_static_2",
  hostname: "legacy.example.com",
  adapterMode: "live",
  status: "connected",
  provider: "hetzner",
  verified: true,
  inSync: false,
  zoneName: "example.com",
  ttlSeconds: 60,
  plannedActiveIps: ["198.51.100.10", "203.0.113.20"],
  remoteIps: ["198.51.100.99"],
  diff: {
    toCreate: ["203.0.113.20"],
    toUpdate: ["198.51.100.10"],
    toDelete: ["198.51.100.99"],
    unchanged: [],
  },
  error: null,
};

const VERIFY_ERROR: EdgeDnsVerifyResultDto = {
  recordId: "dfr_static_2",
  hostname: "legacy.example.com",
  adapterMode: "live",
  status: "error",
  provider: "ovh",
  verified: false,
  inSync: false,
  zoneName: null,
  ttlSeconds: 60,
  plannedActiveIps: ["198.51.100.10"],
  remoteIps: [],
  diff: {
    toCreate: [],
    toUpdate: [],
    toDelete: [],
    unchanged: [],
  },
  error: "Zone lookup failed with status 403.",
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

const expand = async (node: ReactNode): Promise<ReactNode> => {
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (typeof el.type === "function" && el.type.constructor.name === "AsyncFunction") {
    return expand(await (el.type as (p: unknown) => Promise<ReactNode>)(el.props));
  }
  if (el.props.children === undefined || typeof el.type === "function") return el;
  return cloneElement(el, undefined, ...(await Promise.all(Children.toArray(el.props.children).map(expand))));
};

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

describe("edge TLS and DNS failover BFF proxy routes", () => {
  it("GET /api/admin/edge/tls-status checks session, optional clusterId segment, and forwards to v1/edge/tls-status", async () => {
    fetchUpstream.mockResolvedValueOnce(ok(FLEET_CONVERGED));
    const res = await tlsStatusRoute.GET(makeRequest("http://localhost:3000/api/admin/edge/tls-status", "GET"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/tls-status",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    fetchUpstream.mockResolvedValueOnce(ok(FLEET_CONVERGED));
    await tlsStatusRoute.GET(makeRequest("http://localhost:3000/api/admin/edge/tls-status?clusterId=cluster_default", "GET"));
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/edge/tls-status?clusterId=cluster_default",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    fetchUpstream.mockClear();
    const badQuery = await tlsStatusRoute.GET(
      makeRequest("http://localhost:3000/api/admin/edge/tls-status?clusterId=../bad", "GET"),
    );
    expect(badQuery.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    getSessionFromRequest.mockResolvedValueOnce(null);
    expect((await tlsStatusRoute.GET(makeRequest("http://localhost:3000/api/admin/edge/tls-status", "GET"))).status).toBe(401);
  });

  it("POST /api/admin/edge/tls-sync enforces CSRF/Origin, empty body, Idempotency-Key, and forwards to v1/edge/tls-sync", async () => {
    expect(
      (
        await tlsSyncRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/tls-sync", "POST", {
            headers: { "X-CSRF-Token": "wrong" },
            body: {},
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await tlsSyncRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/tls-sync", "POST", {
            headers: { Origin: "https://evil.example" },
            body: {},
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await tlsSyncRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/tls-sync", "POST", {
            body: { unexpected: true },
          }),
        )
      ).status,
    ).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce(ok(FLEET_CONVERGED));
    const res = await tlsSyncRoute.POST(
      makeRequest("http://localhost:3000/api/admin/edge/tls-sync", "POST", {
        headers: { "Idempotency-Key": "idem-tls-sync-1" },
        body: {},
      }),
    );
    expect(res.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/tls-sync",
      expect.objectContaining({ method: "POST", accessToken: "tok", idempotencyKey: "idem-tls-sync-1" }),
    );
  });

  it("GET and PUT /api/admin/edge/dns-failover validate session, CSRF, schema, and forward to v1/edge/dns-failover", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([RECORD_MULTI_A]));
    const getRes = await dnsFailoverRoute.GET(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover?clusterId=cluster_default&organizationId=org_1", "GET"),
    );
    expect(getRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover?clusterId=cluster_default&organizationId=org_1",
      expect.objectContaining({ method: "GET", accessToken: "tok", timeoutMs: undefined }),
    );

    fetchUpstream.mockClear();
    expect(
      (
        await dnsFailoverRoute.GET(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover?organizationId=bad/org", "GET"),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await dnsFailoverRoute.PUT(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover", "PUT", {
            body: {
              clusterId: "cluster_default",
              organizationId: "org_1",
              hostname: "*.wildcard.invalid",
              mode: "managed-multi-a",
              ttlSeconds: 30,
            },
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await dnsFailoverRoute.PUT(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover", "PUT", {
            headers: { "X-CSRF-Token": "bad" },
            body: {
              clusterId: "cluster_default",
              organizationId: "org_1",
              hostname: "app.example.com",
              mode: "managed-multi-a",
              ttlSeconds: 30,
            },
          }),
        )
      ).status,
    ).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const validBody = {
      clusterId: "cluster_default",
      organizationId: "org_1",
      hostname: "app.example.com",
      mode: "managed-multi-a",
      ttlSeconds: 30,
      targetEdgeHostIds: ["host_edge_1"],
    };
    fetchUpstream.mockResolvedValueOnce(ok(RECORD_MULTI_A));
    const putRes = await dnsFailoverRoute.PUT(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover", "PUT", {
        headers: { "Idempotency-Key": "idem-upsert-1" },
        body: validBody,
      }),
    );
    expect(putRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover",
      expect.objectContaining({
        method: "PUT",
        accessToken: "tok",
        timeoutMs: 45_000,
        idempotencyKey: "idem-upsert-1",
        body: validBody,
      }),
    );
  });

  it("DELETE /api/admin/edge/dns-failover/[recordId] validates recordId, CSRF, empty body, and forwards", async () => {
    const badPath = await dnsFailoverRecordRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/bad", "DELETE"),
      { params: Promise.resolve({ recordId: "../evil" }) },
    );
    expect(badPath.status).toBe(400);
    expect(
      (
        await dnsFailoverRecordRoute.DELETE(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1", "DELETE", {
            body: { nope: 1 },
          }),
          { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await dnsFailoverRecordRoute.DELETE(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1", "DELETE", {
            headers: { "X-CSRF-Token": "wrong" },
          }),
          { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
        )
      ).status,
    ).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 204, data: null });
    const delRes = await dnsFailoverRecordRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1", "DELETE", {
        headers: { "Idempotency-Key": "idem-del-1" },
      }),
      { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
    );
    expect(delRes.status).toBe(204);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover/dfr_multi_1",
      expect.objectContaining({
        method: "DELETE",
        accessToken: "tok",
        timeoutMs: 45_000,
        idempotencyKey: "idem-del-1",
      }),
    );
  });

  it("POST /api/admin/edge/dns-failover/[recordId]/sync validates recordId, CSRF, empty body, and forwards", async () => {
    const badPath = await dnsFailoverSyncRoute.POST(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/bad/sync", "POST", { body: {} }),
      { params: Promise.resolve({ recordId: "a/b" }) },
    );
    expect(badPath.status).toBe(400);
    expect(
      (
        await dnsFailoverSyncRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1/sync", "POST", {
            body: { extra: true },
          }),
          { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
        )
      ).status,
    ).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce(ok(RECORD_MULTI_A));
    const syncRes = await dnsFailoverSyncRoute.POST(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1/sync", "POST", {
        headers: { "Idempotency-Key": "idem-sync-1" },
        body: {},
      }),
      { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
    );
    expect(syncRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover/dfr_multi_1/sync",
      expect.objectContaining({ method: "POST", accessToken: "tok", timeoutMs: 45_000, idempotencyKey: "idem-sync-1" }),
    );
  });

  it("GET /api/admin/edge/dns-failover/status checks session and forwards to v1/edge/dns-failover/status", async () => {
    fetchUpstream.mockResolvedValueOnce(ok(DNS_STATUS_LIVE));
    const res = await dnsFailoverStatusRoute.GET(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/status", "GET"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover/status",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    getSessionFromRequest.mockResolvedValueOnce(null);
    expect(
      (
        await dnsFailoverStatusRoute.GET(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/status", "GET"),
        )
      ).status,
    ).toBe(401);
  });

  it("POST /api/admin/edge/dns-failover/[recordId]/verify validates recordId, CSRF, empty body, and forwards", async () => {
    const badPath = await dnsFailoverVerifyRoute.POST(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/bad/verify", "POST", { body: {} }),
      { params: Promise.resolve({ recordId: "a/b" }) },
    );
    expect(badPath.status).toBe(400);
    expect(
      (
        await dnsFailoverVerifyRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1/verify", "POST", {
            body: { extra: true },
          }),
          { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await dnsFailoverVerifyRoute.POST(
          makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1/verify", "POST", {
            headers: { "X-CSRF-Token": "wrong" },
            body: {},
          }),
          { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
        )
      ).status,
    ).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce(ok(VERIFY_IN_SYNC));
    const verifyRes = await dnsFailoverVerifyRoute.POST(
      makeRequest("http://localhost:3000/api/admin/edge/dns-failover/dfr_multi_1/verify", "POST", {
        headers: { "Idempotency-Key": "idem-verify-1" },
        body: {},
      }),
      { params: Promise.resolve({ recordId: "dfr_multi_1" }) },
    );
    expect(verifyRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/edge/dns-failover/dfr_multi_1/verify",
      expect.objectContaining({ method: "POST", accessToken: "tok", timeoutMs: 45_000, idempotencyKey: "idem-verify-1" }),
    );
  });
});

describe("server API helpers for edge TLS and DNS failover", () => {
  it("fetchServerEdgeTlsStatusResult, fetchServerDnsFailoverRecordsResult, and fetchServerDnsFailoverStatusResult distinguish ok, 404, and 5xx", async () => {
    fetchUpstream.mockResolvedValueOnce(ok(FLEET_CONVERGED));
    await expect(fetchServerEdgeTlsStatusResult()).resolves.toEqual({ ok: true, data: FLEET_CONVERGED });

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 503, error: null });
    await expect(fetchServerEdgeTlsStatusResult()).resolves.toEqual({ ok: false, outcome: "error", status: 503 });

    fetchUpstream.mockResolvedValueOnce(ok([RECORD_MULTI_A]));
    await expect(fetchServerDnsFailoverRecordsResult()).resolves.toEqual({ ok: true, data: [RECORD_MULTI_A] });

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 404, error: null });
    await expect(fetchServerDnsFailoverRecordsResult()).resolves.toEqual({ ok: false, outcome: "notFound", status: 404 });

    fetchUpstream.mockResolvedValueOnce(ok(DNS_STATUS_LIVE));
    await expect(fetchServerDnsFailoverStatusResult()).resolves.toEqual({ ok: true, data: DNS_STATUS_LIVE });

    fetchUpstream.mockResolvedValueOnce({ ok: false, status: 502, error: null });
    await expect(fetchServerDnsFailoverStatusResult()).resolves.toEqual({ ok: false, outcome: "error", status: 502 });
  });
});

describe("EdgeTlsFleetPanel", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders converged and diverged fleet states in %s with responsive columns and no actions column", (locale, m) => {
    const t = m.admin.certificates.edgeTls;

    const convergedHtml = renderHtml(
      m,
      createElement(EdgeTlsFleetPanel, { csrfToken: "csrf", initialStatus: FLEET_CONVERGED }),
    );
    expect(convergedHtml).toContain(t.title);
    expect(convergedHtml).toContain("#7");
    expect(convergedHtml).toContain("2 / 2");
    expect(convergedHtml).toContain('data-tone="ok"');
    expect(convergedHtml).toContain(t.statuses.converged);
    expect(convergedHtml).toContain("edge-eu-1.example.test");
    expect(convergedHtml).toContain("fd_hetzner");
    expect(convergedHtml).toContain("7 / 7");
    expect(convergedHtml).not.toContain('data-tone="warn"');
    expect(convergedHtml).not.toContain("w-12 text-right");

    const divergedHtml = renderHtml(
      m,
      createElement(EdgeTlsFleetPanel, { csrfToken: "csrf", initialStatus: FLEET_DIVERGED }),
    );
    expect(divergedHtml).toContain("#8");
    expect(divergedHtml).toContain("1 / 2");
    expect(divergedHtml).toContain('data-tone="warn"');
    expect(divergedHtml).toContain(t.statuses.pending);
    expect(divergedHtml).toContain("7 / 8");
    expect(divergedHtml).toContain("Edge tunnel timeout while pushing certificate bundle");

    // DESIGN.md: faultDomainId and generation columns hidden below sm on BOTH TableHead and TableCell
    expect(divergedHtml).toMatch(new RegExp(`<th class="[^"]*hidden sm:table-cell[^"]*">${t.colFaultDomain}</th>`));
    expect(divergedHtml).toMatch(/<td class="[^"]*hidden sm:table-cell[^"]*">.*?fd_hetzner.*?<\/td>/);
    expect(divergedHtml).toMatch(new RegExp(`<th class="[^"]*hidden sm:table-cell[^"]*">${t.colGeneration}</th>`));
    expect(divergedHtml).toMatch(/<td class="[^"]*hidden sm:table-cell[^"]*">7 \/ 8<\/td>/);

    // Operator i18n copy must never expose internal ADR numbers
    expect(JSON.stringify(t)).not.toContain("ADR-");
    expect(locale).toBeTruthy();
  });

  it("renders LoadError instead of EmptyState when initial read fails", () => {
    const failedHtml = renderHtml(
      en,
      createElement(EdgeTlsFleetPanel, { csrfToken: "csrf", initialStatus: null, readFailed: true }),
    );
    expect(failedHtml).toContain(en.shell.loadErrorTitle);
    expect(failedHtml).not.toContain(en.admin.certificates.edgeTls.empty);
  });

  it("triggers POST /api/admin/edge/tls-sync and updates fleet status", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/tls-sync" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: FLEET_CONVERGED }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeTlsFleetPanel,
      { csrfToken: "csrf-sync", initialStatus: FLEET_DIVERGED },
      en,
    );

    const syncBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.edgeTls.syncButton),
    )!;
    await (syncBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/tls-sync",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-sync" }),
      }),
    );
    const updatedHtml = renderHtml(en, mounted.tree);
    expect(updatedHtml).toContain(en.admin.certificates.edgeTls.syncRequested);
    expect(updatedHtml).toContain("2 / 2");
    expect(updatedHtml).not.toContain("Edge tunnel timeout");
  });

  it("surfaces concrete domain error messages instead of generic validation copy when fleet sync fails", async () => {
    const detailedError = "No healthy edge nodes with a public IPv4 address are enrolled in this cluster.";
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "VALIDATION_ERROR",
            message: detailedError,
            details: [],
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeTlsFleetPanel,
      { csrfToken: "csrf-sync-err", initialStatus: FLEET_DIVERGED },
      en,
    );

    const syncBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.edgeTls.syncButton),
    )!;
    await (syncBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    const errHtml = renderHtml(en, mounted.tree);
    expect(errHtml).toContain(detailedError);
    expect(errHtml).not.toContain(en.errors.VALIDATION_ERROR);
  });
});

describe("EdgeDnsFailoverPanel", () => {
  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders Multi-A and Static A records in %s with responsive columns and SLA tags", (_locale, m) => {
    const d = m.admin.certificates.dnsFailover;
    const tableHtml = renderHtml(
      m,
      createElement(EdgeDnsFailoverPanel, {
        csrfToken: "csrf",
        initialRecords: [RECORD_MULTI_A, RECORD_STATIC_A],
        initialClusters: [CLUSTER],
      }),
    );

    expect(tableHtml).toContain(d.title);
    expect(tableHtml).toContain("app.example.com");
    expect(tableHtml).toContain("legacy.example.com");
    expect(tableHtml).toContain(d.modes["managed-multi-a"]);
    expect(tableHtml).toContain(d.modes["static-single-a"]);
    expect(tableHtml).toContain("198.51.100.10, 203.0.113.20");
    expect(tableHtml).toContain(d.slaLevels["full-cross-provider-ha"]);
    expect(tableHtml).toContain(d.slaLevels["worker-failover-only"]);
    expect(tableHtml).toContain('data-tone="ok"');
    expect(tableHtml).toContain('data-tone="warn"');
    expect(tableHtml).toContain("Single fault domain only");
    expect(tableHtml).toContain("w-12 text-right");

    // DESIGN.md: max 3 columns below sm (hostname, SLA & health, actions); mode hidden < sm, activeIps hidden < md
    expect(tableHtml).toMatch(new RegExp(`<th class="[^"]*hidden sm:table-cell[^"]*">${d.colMode}</th>`));
    expect(tableHtml).toMatch(new RegExp(`<td class="[^"]*hidden sm:table-cell[^"]*">.*?${d.modes["managed-multi-a"]}.*?</td>`));
    expect(tableHtml).toMatch(new RegExp(`<th class="[^"]*hidden md:table-cell[^"]*">${d.colActiveIps}</th>`));
    expect(tableHtml).toMatch(/<td class="[^"]*hidden md:table-cell[^"]*">.*?198\.51\.100\.10, 203\.0\.113\.20.*?<\/td>/);

    expect(JSON.stringify(d)).not.toContain("ADR-");
  });

  it("enforces empty actions column guard and LoadError on failed read", () => {
    const emptyHtml = renderHtml(
      en,
      createElement(EdgeDnsFailoverPanel, {
        csrfToken: "csrf",
        initialRecords: [],
      }),
    );
    expect(emptyHtml).toContain(en.admin.certificates.dnsFailover.empty);
    expect(emptyHtml).not.toContain("w-12 text-right");

    const readOnlyHtml = renderHtml(
      en,
      createElement(EdgeDnsFailoverPanel, {
        csrfToken: "csrf",
        initialRecords: [RECORD_MULTI_A],
        readOnly: true,
      }),
    );
    expect(readOnlyHtml).toContain("app.example.com");
    expect(readOnlyHtml).not.toContain("w-12 text-right");
    expect(readOnlyHtml).not.toContain(en.admin.certificates.dnsFailover.colActions);

    const failedHtml = renderHtml(
      en,
      createElement(EdgeDnsFailoverPanel, {
        csrfToken: "csrf",
        initialRecords: [],
        readFailed: true,
      }),
    );
    expect(failedHtml).toContain(en.shell.loadErrorTitle);
    expect(failedHtml).not.toContain(en.admin.certificates.dnsFailover.empty);
  });

  it("shows Two-Tier managed-multi-a vs static-single-a warn alert in drawer and submits PUT upsert", async () => {
    const upserted: DnsFailoverRecordDto = {
      ...RECORD_MULTI_A,
      id: "dfr_new_1",
      hostname: "edge-ha.example.com",
      mode: "static-single-a",
      slaLevel: "worker-failover-only",
      healthStatus: "unknown",
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover" && init?.method === "PUT") {
        return new Response(JSON.stringify({ data: upserted }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-put",
        initialRecords: [],
        initialClusters: [CLUSTER],
        organizations: [{ id: "org_1", name: "Acme Corp" }],
        edgeNodes: [{ hostId: "host_edge_1", hostname: "edge-eu-1.example.test" }],
      },
      en,
    );

    const openBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.configureButton),
    )!;
    (openBtn.props.onClick as () => void)();
    mounted.render();

    // Default TTL in drawer is 60s (minimum custom TTL on Cloudflare Free/Pro/Business, Hetzner, OVH)
    const ttlInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-ttl")!;
    expect(ttlInput.props.value).toBe("60");

    // Default mode is managed-multi-a -> shows Full cross-provider HA ok notice, no warn alert
    expect(els(mounted.tree).filter((e) => e.type === Alert && e.props.variant === "warn")).toHaveLength(0);
    const multiAHtml = renderHtml(en, mounted.tree);
    expect(multiAHtml).toContain(en.admin.certificates.dnsFailover.multiANoticeTitle);

    // Switch mode to static-single-a -> displays Alert variant="warn" about Worker failover vs cross-provider Edge failover
    const modeSelect = els(mounted.tree).find(
      (e) => e.type === NativeSelect && e.props.id === "dns-failover-mode",
    )!;
    (modeSelect.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "static-single-a" } });
    mounted.render();

    const warnAlerts = els(mounted.tree).filter((e) => e.type === Alert && e.props.variant === "warn");
    expect(warnAlerts).toHaveLength(1);
    const staticHtml = renderHtml(en, mounted.tree);
    expect(staticHtml).toContain(en.admin.certificates.dnsFailover.staticWarnTitle);
    expect(staticHtml).toContain(en.admin.certificates.dnsFailover.staticWarnBody);

    // Enter valid hostname and submit
    const hostInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-hostname")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "edge-ha.example.com" } });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-put" }),
        body: JSON.stringify({
          clusterId: "cluster_default",
          organizationId: "org_1",
          hostname: "edge-ha.example.com",
          mode: "static-single-a",
          ttlSeconds: 60,
        }),
      }),
    );

    const afterHtml = renderHtml(en, mounted.tree);
    expect(afterHtml).toContain("edge-ha.example.com");
    expect(afterHtml).toContain(en.admin.certificates.dnsFailover.savedNotice.replace("{hostname}", "edge-ha.example.com"));
  });

  it("syncs and removes DNS failover records via RowActions with separator before destructive item", async () => {
    const synced: DnsFailoverRecordDto = {
      ...RECORD_STATIC_A,
      healthStatus: "healthy",
      lastError: null,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover/dfr_static_2/sync" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: synced }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/dfr_static_2" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-row",
        initialRecords: [RECORD_STATIC_A],
      },
      en,
    );

    // Check RowActionsSeparator precedes destructive Remove item
    const itemsAndSeps = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem || e.type === RowActionsSeparator,
    );
    expect(itemsAndSeps).toHaveLength(4);
    expect(itemsAndSeps[0]!.type).toBe(RowActionsItem);
    expect(textOf(itemsAndSeps[0]!)).toContain(en.admin.certificates.dnsFailover.syncNow);
    expect(itemsAndSeps[1]!.type).toBe(RowActionsItem);
    expect(textOf(itemsAndSeps[1]!)).toContain(en.admin.certificates.dnsFailover.verifyDryRun);
    expect(itemsAndSeps[2]!.type).toBe(RowActionsSeparator);
    expect(itemsAndSeps[3]!.type).toBe(RowActionsItem);
    expect(itemsAndSeps[3]!.props.tone).toBe("destructive");

    // 1. Trigger Sync now
    await (itemsAndSeps[0]!.props.onSelect as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover/dfr_static_2/sync",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-row" }),
      }),
    );
    const afterSyncHtml = renderHtml(en, mounted.tree);
    expect(afterSyncHtml).toContain(en.admin.certificates.dnsFailover.syncedNotice.replace("{hostname}", "legacy.example.com"));
    expect(afterSyncHtml).toContain(en.admin.certificates.dnsFailover.healthStatuses.healthy);

    // 2. Open Remove confirmation dialog and confirm DELETE
    const removeItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && e.props.tone === "destructive",
    )!;
    (removeItem.props.onSelect as () => void)();
    mounted.render();

    const confirmBtn = els(mounted.tree).find(
      (e) => e.type === Button && e.props.variant === "destructive",
    )!;
    await (confirmBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover/dfr_static_2",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-row" }),
      }),
    );
    const afterRemoveHtml = renderHtml(en, mounted.tree);
    expect(afterRemoveHtml).toContain(en.admin.certificates.dnsFailover.empty);
    expect(afterRemoveHtml).toContain(en.admin.certificates.dnsFailover.removedNotice.replace("{hostname}", "legacy.example.com"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover/status",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("surfaces concrete domain validation messages, mapped reasons, and DOMAIN_CONFLICT fallback via resolveAdminApiError", async () => {
    const detailedValidation =
      "Edge host host_nat_1 uses nat-outbound exposure and cannot publish public DNS A records.";
    let putAttempt = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover" && init?.method === "PUT") {
        putAttempt += 1;
        if (putAttempt === 1) {
          return new Response(
            JSON.stringify({
              error: {
                code: "VALIDATION_ERROR",
                message: detailedValidation,
                details: [],
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            error: {
              code: "DOMAIN_CONFLICT",
              message: "Invalid request",
              details: [],
            },
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/edge/dns-failover/dfr_static_2/sync" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            error: {
              code: "VALIDATION_ERROR",
              message: "Request validation failed.",
              details: [
                {
                  field: "targetEdgeHostIds",
                  reason: "cluster_mismatch",
                  message: "Edge host host_other belongs to cluster_eu.",
                },
              ],
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-err",
        initialRecords: [RECORD_STATIC_A],
        initialClusters: [CLUSTER],
        organizations: [{ id: "org_1", name: "Acme Corp" }],
      },
      en,
    );

    // 1. Trigger sync returning mapped cluster_mismatch reason + concrete detail
    const syncItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.syncNow),
    )!;
    await (syncItem.props.onSelect as () => Promise<void>)();
    mounted.render();

    const afterSyncErrHtml = renderHtml(en, mounted.tree);
    expect(afterSyncErrHtml).toContain(en.admin.hosts.errors.cluster_mismatch);
    expect(afterSyncErrHtml).toContain("Edge host host_other belongs to cluster_eu.");
    expect(afterSyncErrHtml).not.toContain(en.errors.VALIDATION_ERROR);

    // 2. Open drawer and submit PUT returning descriptive VALIDATION_ERROR
    const openBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.configureButton),
    )!;
    (openBtn.props.onClick as () => void)();
    mounted.render();

    const hostInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-hostname")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "fail.example.com" } });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const validationHtml = renderHtml(en, mounted.tree);
    expect(validationHtml).toContain(detailedValidation);
    expect(validationHtml).not.toContain(en.errors.VALIDATION_ERROR);

    // 3. Submit again returning DOMAIN_CONFLICT without concrete message -> localized domainConflict copy
    const formRetry = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (formRetry.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const conflictHtml = renderHtml(en, mounted.tree);
    expect(conflictHtml).toContain(en.admin.certificates.dnsFailover.domainConflict);
    expect(conflictHtml).not.toContain(en.errors.generic);
  });

  it("renders structured API errors via AdminApiErrorAlert, sets aria-invalid on offending fields, and clears errors on input change", async () => {
    let putAttempt = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover" && init?.method === "PUT") {
        putAttempt += 1;
        if (putAttempt === 1) {
          return new Response(
            JSON.stringify({
              error: {
                code: "VALIDATION_ERROR",
                message: "Request validation failed.",
                details: [
                  {
                    field: "targetEdgeHostIds",
                    reason: "nat_node_cannot_be_public_edge",
                    message: "Host edge-nat-1 is nat-outbound.",
                  },
                ],
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            error: {
              code: "DOMAIN_CONFLICT",
              message: "Hostname already exists in org_2.",
              details: [
                {
                  field: "hostname",
                  reason: "domain_conflict",
                  message: "Hostname already exists in org_2.",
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

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-invalid",
        initialRecords: [RECORD_MULTI_A],
        initialClusters: [CLUSTER],
        organizations: [{ id: "org_1", name: "Acme Corp" }],
        edgeNodes: [{ hostId: "host_nat_1", hostname: "edge-nat-1.example.test" }],
      },
      en,
    );

    // Multi-IP cell must not force whitespace-nowrap so long IP lists wrap cleanly.
    const initialHtml = renderHtml(en, mounted.tree);
    expect(initialHtml).not.toMatch(/<span class="[^"]*whitespace-nowrap[^"]*">198\.51\.100\.10, 203\.0\.113\.20<\/span>/);

    // Open drawer and submit invalid hostname -> client-side validation sets aria-invalid on hostname input.
    const openBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.configureButton),
    )!;
    (openBtn.props.onClick as () => void)();
    mounted.render();

    const submitEmpty = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (submitEmpty.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const clientErrHtml = renderHtml(en, mounted.tree);
    expect(clientErrHtml).toContain(en.admin.certificates.dnsFailover.hostnameInvalid);
    expect(clientErrHtml).toMatch(/id="dns-failover-hostname"[^>]*aria-invalid="true"/);

    // Editing hostname clears formError and removes aria-invalid.
    const hostInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-hostname")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "edge.example.com" } });
    mounted.render();

    const clearedHtml = renderHtml(en, mounted.tree);
    expect(clearedHtml).not.toContain(en.admin.certificates.dnsFailover.hostnameInvalid);
    expect(clearedHtml).not.toMatch(/id="dns-failover-hostname"[^>]*aria-invalid="true"/);

    // Submit PUT -> structured nat_node_cannot_be_public_edge error on targetEdgeHostIds via AdminApiErrorAlert.
    const submitNat = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (submitNat.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const natErrHtml = renderHtml(en, mounted.tree);
    expect(natErrHtml).toContain(en.admin.hosts.errors.nat_node_cannot_be_public_edge);
    expect(natErrHtml).toContain("Host edge-nat-1 is nat-outbound.");
    expect(natErrHtml).toContain(">VALIDATION_ERROR</p>");
    expect(natErrHtml).toMatch(/id="dns-failover-target-edges"[^>]*aria-invalid="true"/);

    // Submit PUT again -> DOMAIN_CONFLICT on hostname marks #dns-failover-hostname with aria-invalid="true".
    const submitConflict = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (submitConflict.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const hostnameConflictHtml = renderHtml(en, mounted.tree);
    expect(hostnameConflictHtml).toContain(en.admin.certificates.dnsFailover.domainConflict);
    expect(hostnameConflictHtml).toContain(">DOMAIN_CONFLICT</p>");
    expect(hostnameConflictHtml).toMatch(/id="dns-failover-hostname"[^>]*aria-invalid="true"/);
  });

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)(
    "renders live adapter status bar (live, unconfigured, unsupported-provider) and up to 3 recent auto-sync events in %s",
    (_locale, m) => {
      const d = m.admin.certificates.dnsFailover;

      // Live Cloudflare / Hetzner / OVH
      for (const provider of ["cloudflare", "hetzner", "ovh"] as const) {
        const providerStatus: EdgeDnsFailoverStatusDto = { ...DNS_STATUS_LIVE, provider };
        const html = renderHtml(
          m,
          createElement(EdgeDnsFailoverPanel, {
            csrfToken: "csrf",
            initialRecords: [RECORD_MULTI_A],
            initialStatus: providerStatus,
          }),
        );
        expect(html).toContain(d.adapterConnected.replace("{provider}", m.admin.certificates.providers[provider]));
        expect(html).toContain('data-tone="ok"');
        expect(html).toContain(d.autoSyncActive.replace("{seconds}", "20"));
        expect(html).toContain(d.recentEventsTitle);
        expect(html).toContain(d.autoSyncOutcomes.synced);
        expect(html).toContain(d.autoSyncOutcomes["skipped-all-down"]);
        expect(html).toContain(d.autoSyncOutcomes.error);
        expect(html).toContain("api.example.com");
        expect(html).not.toContain("hidden-oldest.example.com");
      }

      // Unconfigured
      const unconfiguredHtml = renderHtml(
        m,
        createElement(EdgeDnsFailoverPanel, {
          csrfToken: "csrf",
          initialRecords: [],
          initialStatus: DNS_STATUS_UNCONFIGURED,
        }),
      );
      expect(unconfiguredHtml).toContain(d.adapterUnconfigured);
      expect(unconfiguredHtml).toContain(d.autoSyncPaused);
      expect(unconfiguredHtml).toContain(d.lastAutoSyncNever);
      expect(unconfiguredHtml).toContain("No DNS provider configured.");
      expect(unconfiguredHtml).toContain('data-tone="warn"');

      // Unsupported provider
      const unsupportedHtml = renderHtml(
        m,
        createElement(EdgeDnsFailoverPanel, {
          csrfToken: "csrf",
          initialRecords: [],
          initialStatus: DNS_STATUS_UNSUPPORTED,
        }),
      );
      expect(unsupportedHtml).toContain(
        d.adapterUnsupportedWithProvider.replace("{provider}", m.admin.certificates.providers.ionos),
      );
      expect(unsupportedHtml).toContain('data-tone="warn"');
      expect(JSON.stringify(d)).not.toContain("ADR-");
    },
  );

  it("runs dry-run Verify action for in-sync, drift, error, API failure, and clears stale verify result on sync status refresh", async () => {
    let verifyAttempt = 0;
    const updatedStatus: EdgeDnsFailoverStatusDto = {
      ...DNS_STATUS_LIVE,
      provider: "hetzner",
      lastAutoSyncError: "Refreshed after manual sync.",
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover/dfr_static_2/verify" && init?.method === "POST") {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          return new Response(JSON.stringify({ data: VERIFY_IN_SYNC }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (verifyAttempt === 2) {
          return new Response(JSON.stringify({ data: VERIFY_DRIFT }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (verifyAttempt === 3) {
          return new Response(JSON.stringify({ data: VERIFY_ERROR }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            error: {
              code: "VALIDATION_ERROR",
              message: "Request validation failed.",
              details: [
                {
                  field: "recordId",
                  reason: "cluster_mismatch",
                  message: "Record belongs to another cluster.",
                },
              ],
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/edge/dns-failover/dfr_static_2/sync" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: { ...RECORD_STATIC_A, healthStatus: "healthy" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/status" && init?.method === "GET") {
        return new Response(JSON.stringify({ data: updatedStatus }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-verify",
        initialRecords: [RECORD_STATIC_A],
        initialStatus: DNS_STATUS_LIVE,
      },
      en,
    );

    const getVerifyItem = () =>
      els(mounted.tree).find(
        (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.verifyDryRun),
      )!;

    // 1. Verified & in-sync -> Alert ok
    await (getVerifyItem().props.onSelect as () => Promise<void>)();
    mounted.render();
    const inSyncAlert = els(mounted.tree).find((e) => e.type === Alert && e.props.variant === "ok")!;
    expect(inSyncAlert).toBeTruthy();
    const inSyncHtml = renderHtml(en, mounted.tree);
    expect(inSyncHtml).toContain(en.admin.certificates.dnsFailover.verifyStatusInSync);
    expect(inSyncHtml).toContain("example.com");
    expect(inSyncHtml).toContain("198.51.100.10, 203.0.113.20");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover/dfr_static_2/verify",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-verify" }),
      }),
    );

    // 2. Drift pending -> Alert warn with planned vs remote IPs and diff breakdown
    await (getVerifyItem().props.onSelect as () => Promise<void>)();
    mounted.render();
    const driftAlert = els(mounted.tree).find((e) => e.type === Alert && e.props.variant === "warn")!;
    expect(driftAlert).toBeTruthy();
    const driftHtml = renderHtml(en, mounted.tree);
    expect(driftHtml).toContain(en.admin.certificates.dnsFailover.verifyStatusDrift);
    expect(driftHtml).toContain("198.51.100.99");
    expect(driftHtml).toContain("To create: 1");
    expect(driftHtml).toContain("To update: 1");
    expect(driftHtml).toContain("To delete: 1");
    expect(driftHtml).toContain("Unchanged: 0");

    // 3. Dismiss button hides the verify alert
    const dismissBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.verifyDismiss),
    )!;
    (dismissBtn.props.onClick as () => void)();
    mounted.render();
    expect(renderHtml(en, mounted.tree)).not.toContain(en.admin.certificates.dnsFailover.verifyStatusDrift);

    // 4. Verify error outcome -> Alert down, then Sync clears stale verify result and refreshes status bar
    await (getVerifyItem().props.onSelect as () => Promise<void>)();
    mounted.render();
    expect(els(mounted.tree).find((e) => e.type === Alert && e.props.variant === "down")).toBeTruthy();
    expect(renderHtml(en, mounted.tree)).toContain("Zone lookup failed with status 403.");

    const syncItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.syncNow),
    )!;
    await (syncItem.props.onSelect as () => Promise<void>)();
    mounted.render();
    const afterSyncHtml = renderHtml(en, mounted.tree);
    expect(afterSyncHtml).not.toContain("Zone lookup failed with status 403.");
    expect(afterSyncHtml).toContain(en.admin.certificates.dnsFailover.adapterConnected.replace("{provider}", "Hetzner"));
    expect(afterSyncHtml).toContain("Refreshed after manual sync.");

    // 5. HTTP error from verify maps through resolveAdminApiError
    await (getVerifyItem().props.onSelect as () => Promise<void>)();
    mounted.render();
    const errHtml = renderHtml(en, mounted.tree);
    expect(errHtml).toContain(en.admin.hosts.errors.cluster_mismatch);
    expect(errHtml).toContain("Record belongs to another cluster.");
  });

  it("surfaces lastError as a down alert (not ok banner) when HTTP 200 save or sync reports a provider error", async () => {
    const providerErr = "DNS provider API returned HTTP 401";
    const savedWithErr: DnsFailoverRecordDto = {
      ...RECORD_MULTI_A,
      id: "dfr_err_save",
      hostname: "broken.example.com",
      lastError: providerErr,
    };
    const syncedWithErr: DnsFailoverRecordDto = {
      ...RECORD_MULTI_A,
      id: "dfr_multi_1",
      lastError: providerErr,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover" && init?.method === "PUT") {
        return new Response(JSON.stringify({ data: savedWithErr }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/dfr_multi_1/sync" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: syncedWithErr }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/status" && init?.method === "GET") {
        return new Response(JSON.stringify({ data: DNS_STATUS_LIVE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-200-err",
        initialRecords: [RECORD_MULTI_A],
        initialClusters: [CLUSTER],
        organizations: [{ id: "org_1", name: "Acme Corp" }],
      },
      en,
    );

    // 1. Save returning HTTP 200 with lastError -> closes drawer, shows saved row, renders down alert (not ok savedNotice)
    const openBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.configureButton),
    )!;
    (openBtn.props.onClick as () => void)();
    mounted.render();

    const hostInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-hostname")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "broken.example.com" } });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    const afterSaveHtml = renderHtml(en, mounted.tree);
    expect(afterSaveHtml).toContain("broken.example.com");
    expect(afterSaveHtml).not.toContain('data-testid="drawer"');
    expect(afterSaveHtml).toContain(providerErr);
    expect(afterSaveHtml).toContain('role="alert"');
    expect(afterSaveHtml).not.toContain(
      en.admin.certificates.dnsFailover.savedNotice.replace("{hostname}", "broken.example.com"),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/edge/dns-failover/status",
      expect.objectContaining({ method: "GET" }),
    );

    // 2. Sync returning HTTP 200 with lastError -> renders down alert (not ok syncedNotice)
    const syncItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.syncNow),
    )!;
    await (syncItem.props.onSelect as () => Promise<void>)();
    mounted.render();

    const afterSyncHtml = renderHtml(en, mounted.tree);
    expect(afterSyncHtml).toContain(providerErr);
    expect(afterSyncHtml).toContain('role="alert"');
    expect(afterSyncHtml).not.toContain(
      en.admin.certificates.dnsFailover.syncedNotice.replace("{hostname}", "app.example.com"),
    );
  });

  it("omits role=alert from static historical errors and ignores duplicate verify clicks synchronously", async () => {
    const staticHtml = renderHtml(
      en,
      createElement(EdgeDnsFailoverPanel, {
        csrfToken: "csrf-a11y",
        initialRecords: [RECORD_STATIC_A],
        initialStatus: {
          ...DNS_STATUS_LIVE,
          lastAutoSyncError: "Historical auto-sync failure.",
        },
      }),
    );
    expect(staticHtml).toContain("Historical auto-sync failure.");
    expect(staticHtml).toContain("Provider API rate limited.");
    expect(staticHtml).toContain("Single fault domain only");
    expect(staticHtml).not.toContain('role="alert"');

    let resolveVerify!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((res) => {
          resolveVerify = res;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-race",
        initialRecords: [RECORD_STATIC_A],
      },
      en,
    );

    const verifyItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.verifyDryRun),
    )!;
    const onSelect = verifyItem.props.onSelect as () => Promise<void>;

    // Fire two clicks synchronously before re-rendering: busyRef must block the second request.
    const first = onSelect();
    const second = onSelect();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveVerify(
      new Response(JSON.stringify({ data: VERIFY_IN_SYNC }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await Promise.all([first, second]);
    mounted.render();

    expect(renderHtml(en, mounted.tree)).toContain(en.admin.certificates.dnsFailover.verifyStatusInSync);
  });

  it("shows a down error when HTTP 200 sync omits data and clears stale verifyResult on save of the same record", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/edge/dns-failover/dfr_multi_1/verify" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: VERIFY_IN_SYNC }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/dfr_multi_1/sync" && init?.method === "POST") {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover" && init?.method === "PUT") {
        return new Response(JSON.stringify({ data: { ...RECORD_MULTI_A, ttlSeconds: 120 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/edge/dns-failover/status" && init?.method === "GET") {
        return new Response(JSON.stringify({ data: DNS_STATUS_LIVE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      EdgeDnsFailoverPanel,
      {
        csrfToken: "csrf-sync-empty",
        initialRecords: [RECORD_MULTI_A],
        initialClusters: [CLUSTER],
        organizations: [{ id: "org_1", name: "Acme Corp" }],
      },
      en,
    );

    // 1. HTTP 200 sync without data surfaces a down alert instead of the ok synced notice.
    const syncItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.syncNow),
    )!;
    await (syncItem.props.onSelect as () => Promise<void>)();
    mounted.render();

    const emptySyncHtml = renderHtml(en, mounted.tree);
    expect(emptySyncHtml).toContain('role="alert"');
    expect(emptySyncHtml).toContain(en.errors.generic);
    expect(emptySyncHtml).not.toContain(
      en.admin.certificates.dnsFailover.syncedNotice.replace("{hostname}", "app.example.com"),
    );

    // 2. Verify record, then save the same record ID -> stale verifyResult is cleared.
    const verifyItem = els(mounted.tree).find(
      (e) => e.type === RowActionsItem && textOf(e).includes(en.admin.certificates.dnsFailover.verifyDryRun),
    )!;
    await (verifyItem.props.onSelect as () => Promise<void>)();
    mounted.render();
    expect(renderHtml(en, mounted.tree)).toContain('data-testid="dns-failover-verify-result"');

    const openBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.certificates.dnsFailover.configureButton),
    )!;
    (openBtn.props.onClick as () => void)();
    mounted.render();

    const hostInput = els(mounted.tree).find((e) => e.props.id === "dns-failover-hostname")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "app.example.com" } });
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form" && e.props.id === "edge-dns-failover-form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    expect(renderHtml(en, mounted.tree)).not.toContain('data-testid="dns-failover-verify-result"');
  });
});

describe("AdminCertificatesPage integration with Edge panels", () => {
  it("mounts EdgeTlsFleetPanel and EdgeDnsFailoverPanel on /admin/certificates and shows LoadError on upstream failure", async () => {
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/dns-provider") return ok({ provider: null, fieldsSet: [], updatedAt: null, applied: true, ready: false });
      if (path.startsWith("v1/admin/tls-certificates/alerts")) return ok([]);
      if (path.startsWith("v1/admin/tls-certificates")) return ok([]);
      if (path === "v1/admin/sites") return ok({ sites: [], customers: [{ organizationId: "org_1", name: "Acme", ownerEmail: "a@b.test", maxSites: null, siteCount: 0, maxAppStacks: null, appStackCount: 0, maxCpuMilli: null, maxMemoryBytes: null, usedCpuMilli: null, usedMemoryBytes: null }], certificateAlerts: [] });
      if (path === "v1/me") return ok({ platformCapabilities: { manualTlsCertificatesAvailable: true } });
      if (path === "v1/edge/tls-status") return ok(FLEET_CONVERGED);
      if (path === "v1/edge/dns-failover") return ok([RECORD_MULTI_A]);
      if (path === "v1/edge/dns-failover/status") return ok(DNS_STATUS_LIVE);
      if (path === "v1/clusters") return ok([CLUSTER]);
      return { ok: false, status: 404 };
    });

    const pageHtml = renderHtml(en, await expand(await AdminCertificatesPage({ searchParams: Promise.resolve({}) })));
    expect(pageHtml).toContain(en.admin.certificates.edgeTls.title);
    expect(pageHtml).toContain("edge-eu-1.example.test");
    expect(pageHtml).toContain(en.admin.certificates.dnsFailover.title);
    expect(pageHtml).toContain("app.example.com");
    expect(pageHtml).toContain(en.admin.certificates.dnsFailover.adapterConnected.replace("{provider}", "Cloudflare"));

    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/dns-provider") return ok({ provider: null, fieldsSet: [], updatedAt: null, applied: true, ready: false });
      if (path.startsWith("v1/admin/tls-certificates/alerts")) return ok([]);
      if (path.startsWith("v1/admin/tls-certificates")) return ok([]);
      if (path === "v1/admin/sites") return ok({ sites: [], customers: [], certificateAlerts: [] });
      if (path === "v1/me") return ok({ platformCapabilities: { manualTlsCertificatesAvailable: true } });
      if (path === "v1/edge/tls-status") return { ok: false, status: 503, error: null };
      if (path === "v1/edge/dns-failover") return { ok: false, status: 500, error: null };
      if (path === "v1/edge/dns-failover/status") return { ok: false, status: 503, error: null };
      if (path === "v1/clusters") return ok([CLUSTER]);
      return { ok: false, status: 404 };
    });

    const errHtml = renderHtml(en, await expand(await AdminCertificatesPage({ searchParams: Promise.resolve({}) })));
    expect(errHtml).toContain(en.shell.loadErrorTitle);
    expect(errHtml).not.toContain(en.admin.certificates.edgeTls.empty);
    expect(errHtml).not.toContain(en.admin.certificates.dnsFailover.empty);

    // 404 or invalid payload must also render LoadError instead of EmptyState
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/dns-provider") return ok({ provider: null, fieldsSet: [], updatedAt: null, applied: true, ready: false });
      if (path.startsWith("v1/admin/tls-certificates/alerts")) return ok([]);
      if (path.startsWith("v1/admin/tls-certificates")) return ok([]);
      if (path === "v1/admin/sites") return ok({ sites: [], customers: [], certificateAlerts: [] });
      if (path === "v1/me") return ok({ platformCapabilities: { manualTlsCertificatesAvailable: true } });
      if (path === "v1/edge/tls-status") return { ok: false, status: 404, error: null };
      if (path === "v1/edge/dns-failover") return ok({ malformed: true });
      if (path === "v1/clusters") return ok([CLUSTER]);
      return { ok: false, status: 404 };
    });

    const invalidOrNotFoundHtml = renderHtml(
      en,
      await expand(await AdminCertificatesPage({ searchParams: Promise.resolve({}) })),
    );
    expect(invalidOrNotFoundHtml).toContain(en.shell.loadErrorTitle);
    expect(invalidOrNotFoundHtml).not.toContain(en.admin.certificates.edgeTls.empty);
    expect(invalidOrNotFoundHtml).not.toContain(en.admin.certificates.dnsFailover.empty);
  });

  it("both panel source files comply with DESIGN.md rules", () => {
    for (const file of [
      "../src/components/admin/edge-tls-fleet-panel.tsx",
      "../src/components/admin/edge-dns-failover-panel.tsx",
    ]) {
      const src = readFileSync(resolve(__dirname, file), "utf-8");
      expect(src).not.toContain('variant="warning"');
      expect(src).not.toContain("h-4 w-4");
      expect(src).not.toContain("bg-muted");
      expect(src).not.toContain("accent-foreground");
      expect(src).not.toContain("hover:bg-accent");
      expect(src).toContain("size-4");
    }
    const tlsPanelSrc = readFileSync(resolve(__dirname, "../src/components/admin/edge-tls-fleet-panel.tsx"), "utf-8");
    expect(tlsPanelSrc).toContain("motion-reduce:animate-none");
  });
});
