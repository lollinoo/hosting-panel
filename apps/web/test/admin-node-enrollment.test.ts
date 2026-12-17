import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClusterDto, FaultDomainDto, NodeEnrollmentDto } from "@hosting-panel/contracts";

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

import * as clustersRoute from "@/app/api/admin/nodes/clusters/route";
import * as faultDomainsRoute from "@/app/api/admin/nodes/fault-domains/route";
import * as enrollmentsRoute from "@/app/api/admin/nodes/enrollments/route";
import * as enrollmentDetailRoute from "@/app/api/admin/nodes/enrollments/[enrollmentId]/route";
import AdminHostsPage from "@/app/admin/hosts/page";
import { NodeEnrollmentPanel, buildEnrollCommand } from "@/components/admin/node-enrollment-panel";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActionsItem } from "@/components/ui/row-actions";
import { ChipToggle } from "@/components/ui/switch";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-17T16:00:00.000Z";
const EXPIRES = "2026-12-17T17:00:00.000Z";
const TOKEN = "enr_tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

const CLUSTER: ClusterDto = {
  id: "cluster_default",
  name: "Primary Cluster",
  slug: "default",
  wireguardCidr: "10.200.0.0/24",
  createdAt: NOW,
  updatedAt: NOW,
};

const FD_1: FaultDomainDto = {
  id: "fd_se_mi",
  clusterId: "cluster_default",
  name: "ServerEasy Milan",
  slug: "servereasy-milan",
  providerLabel: "ServerEasy",
  createdAt: NOW,
};

const FD_2: FaultDomainDto = {
  id: "fd_hostit_rm",
  clusterId: "cluster_default",
  name: "Host.it Rome",
  slug: "hostit-rome",
  providerLabel: "Host.it",
  createdAt: NOW,
};

const ENROLLMENT_PENDING: NodeEnrollmentDto = {
  id: "enr_pending_1",
  clusterId: "cluster_default",
  faultDomainId: "fd_se_mi",
  label: "worker-mi-01",
  intendedRoles: ["worker", "edge"],
  status: "pending",
  expiresAt: EXPIRES,
  consumedHostId: null,
  createdAt: NOW,
  consumedAt: null,
};

const ENROLLMENT_ENROLLED: NodeEnrollmentDto = {
  id: "enr_enrolled_2",
  clusterId: "cluster_default",
  faultDomainId: "fd_se_mi",
  label: "data-mi-01",
  intendedRoles: ["data"],
  status: "enrolled",
  expiresAt: EXPIRES,
  consumedHostId: "host_2",
  createdAt: NOW,
  consumedAt: NOW,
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

describe("admin nodes BFF proxy routes", () => {
  it("clusters GET and POST forward session token, check CSRF/Origin, and validate body", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([CLUSTER]));
    const getRes = await clustersRoute.GET(makeRequest("http://localhost:3000/api/admin/nodes/clusters", "GET"));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toContain("no-store");
    expect(fetchUpstream).toHaveBeenCalledWith("v1/clusters", expect.objectContaining({ method: "GET", accessToken: "tok" }));

    const createBody = { name: "EU Central", slug: "eu-central", wireguardCidr: "10.201.0.0/24" };
    fetchUpstream.mockResolvedValueOnce(ok({ ...CLUSTER, ...createBody, id: "cluster_eu" }, 201));
    const postRes = await clustersRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/clusters", "POST", { body: createBody }),
    );
    expect(postRes.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/clusters",
      expect.objectContaining({ method: "POST", accessToken: "tok", body: createBody }),
    );

    // Invalid CIDR fails before upstream
    fetchUpstream.mockClear();
    const badRes = await clustersRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/clusters", "POST", {
        body: { name: "Bad", slug: "bad", wireguardCidr: "10.201.0.1/24" },
      }),
    );
    expect(badRes.status).toBe(400);
    expect(await badRes.text()).toContain("VALIDATION_ERROR");
    expect(fetchUpstream).not.toHaveBeenCalled();

    // Missing session -> 401
    getSessionFromRequest.mockResolvedValueOnce(null);
    expect((await clustersRoute.GET(makeRequest("http://localhost:3000/api/admin/nodes/clusters", "GET"))).status).toBe(401);

    // Bad CSRF or foreign Origin -> 403
    expect(
      (
        await clustersRoute.POST(
          makeRequest("http://localhost:3000/api/admin/nodes/clusters", "POST", {
            headers: { "X-CSRF-Token": "wrong" },
            body: createBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await clustersRoute.POST(
          makeRequest("http://localhost:3000/api/admin/nodes/clusters", "POST", {
            headers: { Origin: "https://evil.example" },
            body: createBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("fault-domains GET (with optional clusterId) and POST enforce auth, CSRF, segment and schema guards", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([FD_1]));
    const listRes = await faultDomainsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/nodes/fault-domains?clusterId=cluster_default", "GET"),
    );
    expect(listRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/fault-domains?clusterId=cluster_default",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    fetchUpstream.mockClear();
    const badQueryRes = await faultDomainsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/nodes/fault-domains?clusterId=a/b", "GET"),
    );
    expect(badQueryRes.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const fdBody = { clusterId: "cluster_default", name: "Host.it Rome", slug: "hostit-rome", providerLabel: "Host.it" };
    fetchUpstream.mockResolvedValueOnce(ok(FD_2, 201));
    const postRes = await faultDomainsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/fault-domains", "POST", { body: fdBody }),
    );
    expect(postRes.status).toBe(201);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/fault-domains",
      expect.objectContaining({ method: "POST", accessToken: "tok", body: fdBody }),
    );

    // Passthrough upstream conflict
    fetchUpstream.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: { error: { code: "ALREADY_EXISTS", message: "Slug exists", details: [] } },
    });
    const conflictRes = await faultDomainsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/fault-domains", "POST", { body: fdBody }),
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.text()).toContain("ALREADY_EXISTS");
  });

  it("enrollments GET, POST and DELETE revoke enforce CSRF, auth, path validation and body schemas", async () => {
    fetchUpstream.mockResolvedValueOnce(ok([ENROLLMENT_PENDING]));
    const getRes = await enrollmentsRoute.GET(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments", "GET"),
    );
    expect(getRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/nodes/enrollments",
      expect.objectContaining({ method: "GET", accessToken: "tok" }),
    );

    const enrollBody = {
      clusterId: "cluster_default",
      faultDomainId: "fd_se_mi",
      label: "worker-mi-01",
      intendedRoles: ["worker", "edge"],
      ttlMinutes: 60,
    };
    fetchUpstream.mockResolvedValueOnce(ok({ enrollment: ENROLLMENT_PENDING, enrollmentToken: TOKEN }, 201));
    const postRes = await enrollmentsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments", "POST", { body: enrollBody }),
    );
    expect(postRes.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/nodes/enrollments",
      expect.objectContaining({ method: "POST", accessToken: "tok", body: enrollBody }),
    );

    // Invalid roles fail validation before upstream
    fetchUpstream.mockClear();
    const emptyRoles = await enrollmentsRoute.POST(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments", "POST", {
        body: { ...enrollBody, intendedRoles: [] },
      }),
    );
    expect(emptyRoles.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    // Bad enrollmentId path segment rejected before session check
    getSessionFromRequest.mockClear();
    const badId = await enrollmentDetailRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments/bad", "DELETE"),
      { params: Promise.resolve({ enrollmentId: "../evil" }) },
    );
    expect(badId.status).toBe(400);
    expect(getSessionFromRequest).not.toHaveBeenCalled();

    // Valid DELETE revoke forwards to v1/nodes/enrollments/:id
    fetchUpstream.mockResolvedValueOnce(ok({ ...ENROLLMENT_PENDING, status: "revoked" }));
    const delRes = await enrollmentDetailRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments/enr_pending_1", "DELETE"),
      { params: Promise.resolve({ enrollmentId: "enr_pending_1" }) },
    );
    expect(delRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/nodes/enrollments/enr_pending_1",
      expect.objectContaining({ method: "DELETE", accessToken: "tok" }),
    );

    // Non-empty body rejected on DELETE
    fetchUpstream.mockClear();
    const badDelBody = await enrollmentDetailRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments/enr_pending_1", "DELETE", {
        body: { force: true },
      }),
      { params: Promise.resolve({ enrollmentId: "enr_pending_1" }) },
    );
    expect(badDelBody.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    // CSRF rejection on DELETE
    const csrfDel = await enrollmentDetailRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/nodes/enrollments/enr_pending_1", "DELETE", {
        headers: { "X-CSRF-Token": "stale" },
      }),
      { params: Promise.resolve({ enrollmentId: "enr_pending_1" }) },
    );
    expect(csrfDel.status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("/admin/hosts rendering with multi-node metadata", () => {
  const hosts = [
    {
      id: "host_cp",
      name: "Control Plane 1",
      hostname: "cp-1.example.test",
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
      faultDomainId: "fd_se_mi",
      faultDomainName: "ServerEasy Milan",
      nodeRoles: ["control-plane", "edge", "worker"],
      transportMode: "local-uds",
      wireguardIp: "10.200.0.1",
      enrollmentStatus: "enrolled",
      fencingEpoch: 1,
      tunnelConnected: false,
    },
    {
      id: "host_worker",
      name: "Worker Node 2",
      hostname: "worker-2.example.test",
      ipv4Address: "198.51.100.20",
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
      faultDomainId: "fd_hostit_rm",
      faultDomainName: "Host.it Rome",
      nodeRoles: ["worker", "data"],
      transportMode: "remote-outbound",
      wireguardIp: "10.200.0.2",
      enrollmentStatus: "enrolled",
      fencingEpoch: 2,
      tunnelConnected: true,
    },
    {
      id: "host_disconnected",
      name: "Worker Node 3",
      hostname: "worker-3.example.test",
      ipv4Address: "203.0.113.30",
      ipv6Address: null,
      status: "offline",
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
      faultDomainId: "fd_hostit_rm",
      faultDomainName: null,
      nodeRoles: ["worker"],
      transportMode: "remote-outbound",
      wireguardIp: "10.200.0.3",
      enrollmentStatus: "enrolled",
      fencingEpoch: 4,
      tunnelConnected: false,
    },
  ];

  it.each([
    ["en", en],
    ["it", itMsgs],
  ] as const)("renders fault domains, node roles, transport modes, tunnel pills, WireGuard IP and enrollments in %s", async (lang, m) => {
    mockLocale.current = lang;
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/hosts") return ok(hosts);
      if (path === "v1/clusters") return ok([CLUSTER]);
      if (path === "v1/fault-domains") return ok([FD_1, FD_2]);
      if (path === "v1/nodes/enrollments") return ok([ENROLLMENT_PENDING, ENROLLMENT_ENROLLED]);
      return { ok: false, status: 404, data: null, error: null };
    });

    const el = (await AdminHostsPage()) as ReactElement;
    const html = unescape(
      renderToStaticMarkup(createElement(I18nProvider, { locale: lang, messages: m, children: el })),
    );

    expect(html).toContain("ServerEasy Milan");
    expect(html).toContain("Host.it Rome");
    expect(html).toContain("fd_hostit_rm");
    expect(html).toContain("10.200.0.1");
    expect(html).toContain("10.200.0.2");
    expect(html).toContain("10.200.0.3");
    expect(html).toContain(m.admin.hosts.roles["control-plane"]);
    expect(html).toContain(m.admin.hosts.roles.edge);
    expect(html).toContain(m.admin.hosts.roles.worker);
    expect(html).toContain(m.admin.hosts.roles.data);
    expect(html).toContain(m.admin.hosts.transports["local-uds"]);
    expect(html).toContain(m.admin.hosts.transports["remote-outbound"]);
    expect(html).toContain(`data-tone="ok"`);
    expect(html).toContain(m.admin.hosts.tunnel.connected);
    expect(html).toContain(`data-tone="warn"`);
    expect(html).toContain(m.admin.hosts.tunnel.disconnected);
    expect(html).toContain(m.admin.hosts.enrollments.addNode);
    expect(html).toContain("worker-mi-01");
    expect(html).toContain("data-mi-01");
  });
});

describe("NodeEnrollmentPanel interactions", () => {
  const baseProps = {
    csrfToken: "csrf-123",
    initialClusters: [CLUSTER],
    initialFaultDomains: [FD_1],
    initialEnrollments: [ENROLLMENT_PENDING, ENROLLMENT_ENROLLED],
    controlPlaneUrl: "https://panel.example.test",
  };

  it("creates a fault domain, generates a one-time enrollment command, wipes it on close, and revokes a pending enrollment", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/nodes/fault-domains" && init?.method === "POST") {
        return new Response(JSON.stringify({ data: FD_2 }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/admin/nodes/enrollments" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            data: {
              enrollment: { ...ENROLLMENT_PENDING, id: "enr_new_3", label: "worker-rm-01", faultDomainId: FD_2.id },
              enrollmentToken: TOKEN,
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/nodes/enrollments/enr_pending_1" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ data: { ...ENROLLMENT_PENDING, status: "revoked" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(NodeEnrollmentPanel, baseProps, en);

    // 1. Open "Add node" drawer
    const addBtn = els(mounted.tree).find((e) => e.type === Button && textOf(e).includes(en.admin.hosts.enrollments.addNode))!;
    (addBtn.props.onClick as () => void)();
    mounted.render();

    // 2. Open inline New Fault Domain form and create FD_2
    const newFdBtn = els(mounted.tree).find((e) => e.type === Button && textOf(e).includes(en.admin.hosts.enrollments.newFaultDomain))!;
    (newFdBtn.props.onClick as () => void)();
    mounted.render();

    const fdNameInput = els(mounted.tree).find((e) => e.props.id === "node-fd-name")!;
    (fdNameInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "Host.it Rome" } });
    const fdProviderInput = els(mounted.tree).find((e) => e.props.id === "node-fd-provider")!;
    (fdProviderInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "Host.it" } });
    mounted.render();

    const createFdBtn = els(mounted.tree).find((e) => e.type === Button && textOf(e) === en.admin.hosts.enrollments.createFaultDomain)!;
    await (createFdBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/nodes/fault-domains",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-123" }),
        body: JSON.stringify({
          clusterId: "cluster_default",
          name: "Host.it Rome",
          slug: "host-it-rome",
          providerLabel: "Host.it",
        }),
      }),
    );

    // 3. Select edge role (in addition to default worker), fill node label, submit enrollment
    const fdSelect = els(mounted.tree).find((e) => e.type === NativeSelect && e.props.id === "node-enroll-fault-domain")!;
    expect(fdSelect.props.value).toBe(FD_2.id);

    const labelInput = els(mounted.tree).find((e) => e.props.id === "node-enroll-label")!;
    (labelInput.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "worker-rm-01" } });

    const edgeChip = els(mounted.tree).find((e) => e.type === ChipToggle && textOf(e) === en.admin.hosts.roles.edge)!;
    (edgeChip.props.onToggle as () => void)();
    mounted.render();

    const form = els(mounted.tree).find((e) => e.type === "form")!;
    await (form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/nodes/enrollments",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-123" }),
        body: JSON.stringify({
          clusterId: "cluster_default",
          faultDomainId: FD_2.id,
          label: "worker-rm-01",
          intendedRoles: ["worker", "edge"],
          ttlMinutes: 60,
        }),
      }),
    );

    // 4. Verify one-time command + notice are displayed (preserving selected roles even when bootstrap-info is unavailable)
    const expectedCmd = buildEnrollCommand("https://panel.example.test", TOKEN, {
      roles: ["worker", "edge"],
    });
    const cmdPre = els(mounted.tree).find((e) => e.props["data-testid"] === "enrollment-command")!;
    expect(textOf(cmdPre)).toBe(expectedCmd);
    const markupOpen = renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }));
    expect(markupOpen).toContain(en.admin.hosts.enrollments.commandNotice);
    expect(markupOpen).toContain(en.admin.hosts.enrollments.copyCommand);

    // 5. Close drawer and verify one-time token/command are wiped from rendered state
    const doneBtn = els(mounted.tree).find((e) => e.type === Button && textOf(e) === en.admin.hosts.enrollments.done)!;
    (doneBtn.props.onClick as () => void)();
    mounted.render();
    const markupClosed = renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }));
    expect(markupClosed).not.toContain(TOKEN);
    expect(markupClosed).toContain("worker-rm-01");

    // 6. Revoke the initial pending enrollment (second row, after prepended enr_new_3) via RowActions + confirmation Dialog
    const revokeItems = els(mounted.tree).filter(
      (e) => e.type === RowActionsItem && textOf(e) === en.admin.hosts.enrollments.revoke,
    );
    expect(revokeItems).toHaveLength(2);
    (revokeItems[1]!.props.onSelect as () => void)();
    mounted.render();

    const confirmRevokeBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e) === en.admin.hosts.enrollments.revokeConfirm,
    )!;
    await (confirmRevokeBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/nodes/enrollments/enr_pending_1",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "X-CSRF-Token": "csrf-123" }),
      }),
    );
    const markupAfterRevoke = renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }));
    expect(markupAfterRevoke).toContain(en.admin.hosts.enrollments.revokedNotice);
    expect(markupAfterRevoke).toContain(en.admin.hosts.enrollments.statuses.revoked);
  });

  it("never persists tokens in browser storage and obeys layout/token rules", () => {
    const src = readFileSync(resolve(__dirname, "../src/components/admin/node-enrollment-panel.tsx"), "utf-8");
    expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|console\./);
    expect(src).toContain("NativeSelect");
    expect(src).toContain("RowActions");
    expect(src).toContain("refusalCode");
  });

  it("omits the actions column when no pending enrollments exist and suppresses noClusters when topologyReadFailed is true", () => {
    const noPendingHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(NodeEnrollmentPanel, {
            ...baseProps,
            initialEnrollments: [ENROLLMENT_ENROLLED],
          }),
        }),
      ),
    );
    expect(noPendingHtml).toContain("data-mi-01");
    expect(noPendingHtml).not.toContain(en.admin.hosts.colActions);
    expect(noPendingHtml).not.toContain("w-12 text-right");

    const mountedFailed = mountWithHooks(
      NodeEnrollmentPanel,
      {
        ...baseProps,
        initialClusters: [],
        initialFaultDomains: [],
        topologyReadFailed: true,
      },
      en,
    );
    const addBtn = els(mountedFailed.tree).find((e) => e.type === Button && textOf(e).includes(en.admin.hosts.enrollments.addNode))!;
    (addBtn.props.onClick as () => void)();
    mountedFailed.render();
    const drawerHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mountedFailed.tree as ReactElement }),
      ),
    );
    expect(drawerHtml).toContain(en.shell.loadErrorTitle);
    expect(drawerHtml).not.toContain(en.admin.hosts.enrollments.noClusters);
  });

  it("builds a staging TLS-pinned 1-liner command without -k when tlsPinRequired is true", () => {
    const fakePem = "-----BEGIN CERTIFICATE-----\nMIIBTEST\n-----END CERTIFICATE-----\n";
    const fakeSha = "a".repeat(64);
    const cmd = buildEnrollCommand("https://45-138-202-116.sslip.io", TOKEN, {
      roles: ["worker", "edge"],
      bootstrapInfo: {
        controlPlaneUrl: "https://45-138-202-116.sslip.io",
        releaseVersion: "0.24.0",
        tlsPinRequired: true,
        tlsCaFingerprintSha256: fakeSha,
        tlsCaCertPem: fakePem,
        bootstrapScriptPath: "/v1/nodes/bootstrap-script",
        wireguardUdpPort: 51820,
      },
    });
    expect(cmd).toContain('CA="$(mktemp)"');
    expect(cmd).toContain('--cacert "$CA"');
    expect(cmd).toContain('--ca-cert "$CA"');
    expect(cmd).toContain(`--ca-sha256 ${fakeSha}`);
    expect(cmd).toContain("--roles worker,edge");
    expect(cmd).toContain("--version 0.24.0");
    expect(cmd).not.toContain("/tmp/hp-cp-ca.pem");
    expect(cmd).not.toContain(" -k ");
    expect(cmd).not.toContain("--insecure");
  });

  it("completes the 4-step SSH provisioning wizard with TOFU host key confirmation and wipes credentials", async () => {
    const fingerprint = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";
    const sshPass = "EphemeralSshPass_42!";

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/nodes/provisioning/preflight" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            data: {
              host: "203.0.113.50",
              port: 22,
              username: "root",
              hostKeyAlgorithm: "ssh-ed25519",
              hostKeyFingerprintSha256: fingerprint,
              osId: "ubuntu",
              osVersion: "24.04",
              osCodename: "noble",
              osSupported: true,
              architecture: "x86_64",
              kernelRelease: "6.8.0",
              hostname: "worker-se-01",
              detectedIpv4: "203.0.113.50",
              totalCpuMilli: 4000,
              totalMemoryBytes: "8589934592",
              totalStorageBytes: "85899345920",
              dockerInstalled: false,
              dockerApiVersion: null,
              wireguardInstalled: false,
              detectedSshPorts: [22],
              sudoAvailable: true,
              warnings: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/admin/nodes/provisioning/jobs" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            data: {
              jobId: "nprov_test_1",
              enrollmentId: "nenr_test_1",
              clusterId: "cluster_default",
              faultDomainId: FD_1.id,
              label: "worker-ssh-01",
              intendedRoles: ["worker"],
              nodePoolId: null,
              targetHost: "203.0.113.50",
              targetPort: 22,
              hostKeyFingerprintSha256: fingerprint,
              status: "succeeded",
              currentStep: "start_verify",
              steps: [],
              logs: ["[HP-STEP preflight succeeded] Verified ubuntu 24.04"],
              enrolledHostId: "host_ssh_01",
              wireguardIp: "10.200.0.9",
              wireguardStatus: "configured_pending_udp",
              tunnelStatus: {
                executorConnected: true,
                hostAgentConnected: true,
                heartbeatReceived: true,
              },
              errorCode: null,
              errorMessage: null,
              startedAt: NOW,
              finishedAt: NOW,
            },
          }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(NodeEnrollmentPanel, baseProps, en);

    // Step 1: Open SSH Wizard directly, fill label, click "Continue to SSH"
    const openSshBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.hosts.enrollments.wizard.openSshWizard),
    )!;
    (openSshBtn.props.onClick as () => void)();
    mounted.render();

    const labelInput = els(mounted.tree).find((e) => e.props.id === "node-enroll-label")!;
    (labelInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "worker-ssh-01" },
    });
    mounted.render();

    const step1Form = els(mounted.tree).find((e) => e.type === "form")!;
    await (step1Form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    // Step 2: Fill SSH host & ephemeral password, run pre-flight TOFU inspection
    const hostInput = els(mounted.tree).find((e) => e.props.id === "ssh-host")!;
    (hostInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "203.0.113.50" },
    });
    const passInput = els(mounted.tree).find((e) => e.props.id === "ssh-password")!;
    (passInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: sshPass },
    });
    mounted.render();

    const step2Form = els(mounted.tree).find((e) => e.type === "form")!;
    await (step2Form.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault() {},
    });
    mounted.render();

    // Confirm TOFU host key fingerprint checkbox is displayed and required
    const preflightBox = els(mounted.tree).find(
      (e) => e.props["data-testid"] === "ssh-preflight-result",
    )!;
    expect(textOf(preflightBox)).toContain(fingerprint);

    const startBtnBefore = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e) === en.admin.hosts.enrollments.wizard.startProvisioning,
    )!;
    expect(startBtnBefore.props.disabled).toBe(true);

    const confirmCheckbox = els(mounted.tree).find((e) => e.props.id === "ssh-confirm-host-key")!;
    (confirmCheckbox.props.onChange as (ev: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    mounted.render();

    const startBtnAfter = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e) === en.admin.hosts.enrollments.wizard.startProvisioning,
    )!;
    expect(startBtnAfter.props.disabled).toBe(false);
    await (startBtnAfter.props.onClick as () => Promise<void>)();
    mounted.render();

    // Step 4: Node ready summary with WireGuard UDP diagnostic notice and zero SSH password in markup
    const readyHtml = unescape(
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: "en", messages: en, children: mounted.tree as ReactElement }),
      ),
    );
    expect(readyHtml).toContain(en.admin.hosts.enrollments.wizard.readyTitle);
    expect(readyHtml).toContain(en.admin.hosts.enrollments.wizard.wireguardPendingNotice);
    expect(readyHtml).toContain("/admin/hosts/host_ssh_01");
    expect(readyHtml).toContain("10.200.0.9");
    expect(readyHtml).not.toContain(sshPass);
  });
});
