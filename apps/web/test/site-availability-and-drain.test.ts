import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostDto,
  ManagedServiceDto,
  OperationDto,
  SiteAvailabilityDto,
} from "@hosting-panel/contracts";

const fetchUpstream = vi.fn();
const getSessionFromRequest = vi.fn();
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("@/lib/server-session", () => ({
  getSessionFromRequest: (...args: unknown[]) => getSessionFromRequest(...args),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/admin/hosts/host_1",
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

import * as availabilityRoute from "@/app/api/admin/sites/[siteId]/availability/route";
import * as siteExternalManagedServicesRoute from "@/app/api/admin/sites/[siteId]/external-managed-services/route";
import * as siteManagedServicesRoute from "@/app/api/admin/sites/[siteId]/managed-services/route";
import * as siteManagedServiceItemRoute from "@/app/api/admin/sites/[siteId]/managed-services/[managedServiceId]/route";
import * as rotateManagedCredsRoute from "@/app/api/bff/orgs/[orgId]/managed-services/[serviceId]/rotate-credentials/route";
import * as moveRoute from "@/app/api/admin/sites/[siteId]/move/route";
import * as drainRoute from "@/app/api/admin/hosts/[hostId]/drain/route";
import * as resumeRoute from "@/app/api/admin/hosts/[hostId]/resume/route";
import { AdminApiErrorAlert } from "@/components/admin/admin-api-error-alert";
import { HostDrainPanel } from "@/components/admin/host-drain-panel";
import {
  MoveSiteDialog,
  SiteAvailabilityPanel,
} from "@/components/admin/site-availability-panel";
import { ManagedServicesPanel } from "@/components/app-stacks/managed-services-panel";
import { OperationTimeline } from "@/components/shared/operation-timeline";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActionsItem } from "@/components/ui/row-actions";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { resolveAdminApiError } from "@/lib/admin-api-error";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { unescape } from "./markup-helpers";

const NOW = "2026-12-19T08:00:00.000Z";

const AVAILABILITY_SINGLE: SiteAvailabilityDto = {
  siteId: "site_1",
  haTier: "single",
  fencingEpoch: 3,
  nodePoolId: "pool_default",
  warmFailoverTargetId: null,
  warmFailoverTargetName: null,
  warmFailoverIntervalMinutes: null,
  lastWarmSyncAt: null,
  hostId: "host_1",
  hostName: "Worker One",
  hostHostname: "worker-1.example.test",
  faultDomainId: "fd_milan",
  faultDomainName: "EU Milan",
  healthyWorkerCount: 2,
  eligibleTargetHosts: [
    {
      hostId: "host_2",
      name: "Worker Two",
      hostname: "worker-2.example.test",
      faultDomainId: "fd_frankfurt",
      faultDomainName: "EU Frankfurt",
      nodePoolId: "pool_default",
      hostingMode: "dedicated",
      tunnelConnected: true,
    },
    {
      hostId: "host_3",
      name: "Worker Three",
      hostname: "worker-3.example.test",
      faultDomainId: "fd_paris",
      faultDomainName: "EU Paris",
      nodePoolId: "pool_default",
      hostingMode: "dedicated",
      tunnelConnected: false,
    },
  ],
  eligibleS3Targets: [
    {
      id: "bt_s3_offsite",
      name: "Offsite S3",
      faultDomainId: "fd_frankfurt",
      faultDomainName: "EU Frankfurt",
      enabled: true,
      distinctFaultDomain: true,
    },
    {
      id: "bt_s3_local",
      name: "Same-DC S3",
      faultDomainId: "fd_milan",
      faultDomainName: "EU Milan",
      enabled: true,
      distinctFaultDomain: false,
    },
  ],
};

const AVAILABILITY_WARM: SiteAvailabilityDto = {
  ...AVAILABILITY_SINGLE,
  haTier: "warm-failover",
  warmFailoverTargetId: "bt_s3_offsite",
  warmFailoverTargetName: "Offsite S3",
  warmFailoverIntervalMinutes: 15,
  lastWarmSyncAt: NOW,
};

function makeHost(over: Partial<HostDto> = {}): HostDto {
  return {
    id: "host_1",
    name: "Worker One",
    hostname: "worker-1.example.test",
    ipv4Address: "198.51.100.11",
    ipv6Address: null,
    status: "ready",
    hostingMode: "dedicated",
    securityReviewed: true,
    enrollmentStatus: "enrolled",
    transportMode: "remote-outbound",
    tunnelConnected: true,
    nodeRoles: ["worker"],
    faultDomainId: "fd_milan",
    faultDomainName: "EU Milan",
    totalCpuMilli: 4000,
    totalMemoryBytes: "8589934592",
    totalStorageBytes: "107374182400",
    allocatedCpuMilli: 0,
    allocatedMemoryBytes: "0",
    allocatedStorageBytes: "0",
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  } as HostDto;
}

const PEER_HOST = makeHost({
  id: "host_2",
  name: "Worker Two",
  hostname: "worker-2.example.test",
  faultDomainId: "fd_frankfurt",
  faultDomainName: "EU Frankfurt",
});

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

const renderHtml = (node: ReactNode) =>
  unescape(
    renderToStaticMarkup(
      createElement(I18nProvider, { locale: "en", messages: en, children: node }),
    ),
  );

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  fetchUpstream.mockReset();
  getSessionFromRequest.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
  getSessionFromRequest.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("site availability, move, drain, and resume BFF routes", () => {
  it("GET/PUT /api/admin/sites/[siteId]/availability validates segments and body and forwards upstream", async () => {
    const badGet = await availabilityRoute.GET(
      makeRequest("http://localhost:3000/api/admin/sites/..%2Fbad/availability", "GET"),
      { params: Promise.resolve({ siteId: "../bad" }) },
    );
    expect(badGet.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: AVAILABILITY_SINGLE },
    });
    const okGet = await availabilityRoute.GET(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/availability", "GET"),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okGet.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledWith(
      "v1/admin/sites/site_1/availability",
      expect.objectContaining({ method: "GET", timeoutMs: 20_000 }),
    );

    const badPut = await availabilityRoute.PUT(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/availability", "PUT", {
        headers: { "Idempotency-Key": "idem-1" },
        body: { haTier: "invalid-tier" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(badPut.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: { ...AVAILABILITY_SINGLE, haTier: "active-active" } },
    });
    const activePut = await availabilityRoute.PUT(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/availability", "PUT", {
        headers: { "Idempotency-Key": "idem-aa" },
        body: { haTier: "active-active", warmFailoverTargetId: null, warmFailoverIntervalMinutes: null },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(activePut.status).toBe(200);

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: AVAILABILITY_WARM },
    });
    const okPut = await availabilityRoute.PUT(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/availability", "PUT", {
        headers: { "Idempotency-Key": "idem-2" },
        body: {
          haTier: "warm-failover",
          warmFailoverTargetId: "bt_s3_offsite",
          warmFailoverIntervalMinutes: 15,
        },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okPut.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/availability",
      expect.objectContaining({
        method: "PUT",
        timeoutMs: 20_000,
        idempotencyKey: "idem-2",
      }),
    );
  });

  it("POST /api/admin/sites/[siteId]/move validates input and forwards with 30s timeout", async () => {
    const badSeg = await moveRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/bad%2Fid/move", "POST", {
        headers: { "Idempotency-Key": "idem-3" },
        body: { targetHostId: "host_2" },
      }),
      { params: Promise.resolve({ siteId: "bad/id" }) },
    );
    expect(badSeg.status).toBe(400);

    const badBody = await moveRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/move", "POST", {
        headers: { "Idempotency-Key": "idem-4" },
        body: {},
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(badBody.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 202,
      data: {
        data: {
          operationId: "op_move_1",
          status: "queued",
          siteId: "site_1",
          sourceHostId: "host_1",
          targetHostId: "host_2",
          backupTargetId: "bt_s3_offsite",
        },
      },
    });
    const okPost = await moveRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/move", "POST", {
        headers: { "Idempotency-Key": "idem-5" },
        body: { targetHostId: "host_2", backupTargetId: "bt_s3_offsite" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okPost.status).toBe(202);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/move",
      expect.objectContaining({
        method: "POST",
        timeoutMs: 30_000,
        idempotencyKey: "idem-5",
      }),
    );
  });

  it("POST /api/admin/hosts/[hostId]/drain and /resume validate and forward with expected timeouts", async () => {
    const badDrainSeg = await drainRoute.POST(
      makeRequest("http://localhost:3000/api/admin/hosts/../drain", "POST", {
        headers: { "Idempotency-Key": "idem-6" },
        body: {},
      }),
      { params: Promise.resolve({ hostId: ".." }) },
    );
    expect(badDrainSeg.status).toBe(400);

    const badDrainBody = await drainRoute.POST(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/drain", "POST", {
        headers: { "Idempotency-Key": "idem-7" },
        body: { unexpected: true },
      }),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(badDrainBody.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 202,
      data: {
        data: {
          operationId: "op_drain_1",
          status: "queued",
          hostId: "host_1",
          hostedSiteCount: 1,
        },
      },
    });
    const okDrain = await drainRoute.POST(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/drain", "POST", {
        headers: { "Idempotency-Key": "idem-8" },
        body: { targetHostId: "host_2" },
      }),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(okDrain.status).toBe(202);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_1/drain",
      expect.objectContaining({
        method: "POST",
        timeoutMs: 30_000,
        idempotencyKey: "idem-8",
      }),
    );

    const badResumeBody = await resumeRoute.POST(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/resume", "POST", {
        headers: { "Idempotency-Key": "idem-9" },
        body: { extra: "nope" },
      }),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(badResumeBody.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { data: makeHost({ status: "ready" }) },
    });
    const okResume = await resumeRoute.POST(
      makeRequest("http://localhost:3000/api/admin/hosts/host_1/resume", "POST", {
        headers: { "Idempotency-Key": "idem-10" },
        body: {},
      }),
      { params: Promise.resolve({ hostId: "host_1" }) },
    );
    expect(okResume.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/hosts/host_1/resume",
      expect.objectContaining({
        method: "POST",
        timeoutMs: 25_000,
        idempotencyKey: "idem-10",
      }),
    );
  });
});

describe("SiteAvailabilityPanel and MoveSiteDialog", () => {
  it("renders warm-failover facts including server link, S3 target, interval, and healthy worker count", () => {
    const html = renderHtml(
      createElement(SiteAvailabilityPanel, {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: AVAILABILITY_WARM,
        csrfToken: "csrf-1",
        m: en,
      }),
    );
    expect(html).toContain(en.admin.sites.availability.title);
    expect(html).toContain(en.admin.sites.availability.tiers["warm-failover"]);
    expect(html).toContain('href="/admin/hosts/host_1"');
    expect(html).toContain("worker-1.example.test");
    expect(html).toContain("EU Milan");
    expect(html).toContain("Offsite S3");
    expect(html).toContain(en.admin.sites.availability.intervals["15"]);
  });

  it("saves warm-failover configuration through PUT and surfaces policy refusal via resolveAdminApiError", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      SiteAvailabilityPanel,
      {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: AVAILABILITY_SINGLE,
        csrfToken: "csrf-tok",
        m: en,
      },
      en,
    );

    const configureBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.availability.configure,
    );
    expect(configureBtn).toBeDefined();
    (configureBtn!.props.onClick as () => void)();
    mounted.render();

    const tierSelect = els(mounted.tree).find(
      (el) => el.type === NativeSelect && el.props.value === "single",
    );
    expect(tierSelect).toBeDefined();
    (tierSelect!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "warm-failover" },
    });
    mounted.render();

    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          el.props.variant === "warn" &&
          textOf(el).includes(en.admin.sites.availability.policyHintTitle),
      ),
    ).toBe(true);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            details: [
              {
                field: "warmFailoverTargetId",
                reason: "warm_failover_same_fault_domain",
                message: "Same fault domain.",
              },
            ],
          },
        },
        422,
      ),
    );

    const form = els(mounted.tree).find((el) => el.type === "form");
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    const errorAlert = els(mounted.tree).find((el) => el.type === AdminApiErrorAlert && el.props.error);
    expect(errorAlert).toBeDefined();
    expect((errorAlert!.props.error as { message: string }).message).toBe(
      en.admin.hosts.errors.warm_failover_same_fault_domain,
    );

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: AVAILABILITY_WARM }, 200));
    const retryForm = els(mounted.tree).find((el) => el.type === "form");
    await (retryForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/sites/site_1/availability",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-CSRF-Token": "csrf-tok",
          "Idempotency-Key": expect.any(String),
        }),
        body: JSON.stringify({
          haTier: "warm-failover",
          warmFailoverTargetId: "bt_s3_offsite",
          warmFailoverIntervalMinutes: 15,
        }),
      }),
    );
    expect(router.refresh).toHaveBeenCalled();
    expect(
      els(mounted.tree).some(
        (el) => el.type === Alert && textOf(el).includes(en.admin.sites.availability.savedNotice),
      ),
    ).toBe(true);
    mounted.unmount();
  });

  it("MoveSiteDialog lazily fetches availability, disables disconnected hosts, posts move, and follows operation", async () => {
    vi.useFakeTimers();
    const onMoved = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: AVAILABILITY_SINGLE }, 200));

    const mounted = mountWithHooks(
      MoveSiteDialog,
      {
        open: true,
        onOpenChange: vi.fn(),
        siteId: "site_1",
        siteName: "Main Site",
        currentHostId: "host_1",
        csrfToken: "csrf-move",
        m: en,
        onMoved,
      },
      en,
    );

    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/sites/site_1/availability",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );

    const options = els(mounted.tree).filter((el) => el.type === "option");
    const disconnectedOpt = options.find((opt) => opt.props.value === "host_3");
    expect(disconnectedOpt?.props.disabled).toBe(true);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            operationId: "op_move_99",
            status: "queued",
            siteId: "site_1",
            sourceHostId: "host_1",
            targetHostId: "host_2",
            backupTargetId: "bt_s3_offsite",
          },
        },
        202,
      ),
    );
    const doneOp: OperationDto = {
      id: "op_move_99",
      organizationId: "org_1",
      requestedByUserId: "usr_admin",
      kind: "site.move",
      resourceType: "site",
      resourceId: "site_1",
      status: "succeeded",
      steps: [],
      errorCode: null,
      errorMessage: null,
      submittedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: doneOp }, 200));

    const form = els(mounted.tree).find((el) => el.type === "form");
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/admin/sites/site_1/move",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-move",
          "Idempotency-Key": expect.any(String),
        }),
        body: JSON.stringify({ targetHostId: "host_2" }),
      }),
    );

    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    mounted.render();

    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalled();
    expect(
      els(mounted.tree).some(
        (el) => el.type === Alert && textOf(el).includes(en.admin.sites.move.succeededNotice),
      ),
    ).toBe(true);
    mounted.unmount();
  });

  it("MoveSiteDialog disables submit without enabled S3 targets and surfaces site_move_requires_s3 refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            details: [
              {
                field: "backupTargetId",
                reason: "site_move_requires_s3",
                message: "No S3 target.",
              },
            ],
          },
        },
        422,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      MoveSiteDialog,
      {
        open: true,
        onOpenChange: vi.fn(),
        siteId: "site_1",
        siteName: "Main Site",
        currentHostId: "host_1",
        initialAvailability: AVAILABILITY_SINGLE,
        eligibleTargetHosts: AVAILABILITY_SINGLE.eligibleTargetHosts,
        eligibleS3Targets: [
          {
            ...AVAILABILITY_SINGLE.eligibleS3Targets[0]!,
            enabled: false,
          },
        ],
        csrfToken: "csrf-move",
        m: en,
      },
      en,
    );

    const submitBtn = els(mounted.tree).find(
      (el) => el.type === Button && el.props.type === "submit",
    );
    expect(submitBtn).toBeDefined();
    expect(submitBtn!.props.disabled).toBe(true);
    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          el.props.variant === "warn" &&
          textOf(el).includes(en.admin.sites.move.noS3TargetsHint),
      ),
    ).toBe(true);

    const form = els(mounted.tree).find((el) => el.type === "form");
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    const errorAlert = els(mounted.tree).find((el) => el.type === AdminApiErrorAlert && el.props.error);
    expect((errorAlert!.props.error as { message: string }).message).toBe(
      en.admin.hosts.errors.site_move_requires_s3,
    );
    mounted.unmount();
  });

  it("MoveSiteDialog stops polling and renders warning alert when move status becomes unknown", async () => {
    vi.useFakeTimers();
    const onMoved = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            operationId: "op_move_unknown",
            status: "queued",
            siteId: "site_1",
            sourceHostId: "host_1",
            targetHostId: "host_2",
            backupTargetId: "bt_s3_offsite",
          },
        },
        202,
      ),
    );
    const unknownOp: OperationDto = {
      id: "op_move_unknown",
      organizationId: "org_1",
      requestedByUserId: "usr_admin",
      kind: "site.move",
      resourceType: "site",
      resourceId: "site_1",
      status: "unknown",
      steps: [],
      errorCode: "OPERATION_AMBIGUOUS",
      errorMessage: "Target host did not acknowledge cutover.",
      submittedAt: NOW,
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: unknownOp }, 200));

    const mounted = mountWithHooks(
      MoveSiteDialog,
      {
        open: true,
        onOpenChange: vi.fn(),
        siteId: "site_1",
        siteName: "Main Site",
        currentHostId: "host_1",
        initialAvailability: AVAILABILITY_SINGLE,
        eligibleTargetHosts: AVAILABILITY_SINGLE.eligibleTargetHosts,
        eligibleS3Targets: AVAILABILITY_SINGLE.eligibleS3Targets,
        csrfToken: "csrf-move",
        m: en,
        onMoved,
      },
      en,
    );

    const form = els(mounted.tree).find((el) => el.type === "form");
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    mounted.render();

    const warnAlert = els(mounted.tree).find(
      (el) =>
        el.type === Alert &&
        el.props.variant === "warn" &&
        textOf(el).includes(en.admin.sites.move.unknownNotice),
    );
    expect(warnAlert).toBeDefined();
    expect(textOf(warnAlert!)).toContain("op_move_unknown");
    expect(textOf(warnAlert!)).toContain("Target host did not acknowledge cutover.");
    expect(onMoved).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalled();
    expect(
      els(mounted.tree).some((el) => el.type === Button && el.props.type === "submit"),
    ).toBe(false);

    const callsAfterUnknown = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(fetchMock.mock.calls.length).toBe(callsAfterUnknown);
    mounted.unmount();
  });
});

describe("HostDrainPanel", () => {
  it("renders status-specific guidance for drained, draining, and offline hosts", () => {
    const drainedHtml = renderHtml(
      createElement(HostDrainPanel, {
        host: makeHost({ status: "drained" }),
        hostedSites: [],
        peerHosts: [PEER_HOST],
        s3Targets: [{ id: "bt_1", name: "Offsite S3", enabled: true }],
        csrfToken: "csrf",
        m: en,
      }),
    );
    expect(drainedHtml).toContain(en.admin.hosts.drain.drainedNotice);
    expect(drainedHtml).toContain(en.admin.hosts.drain.resumeButton);
    expect(drainedHtml).not.toContain(`</svg>${en.admin.hosts.drain.drainButton}</button>`);

    const drainingHtml = renderHtml(
      createElement(HostDrainPanel, {
        host: makeHost({ status: "draining" }),
        hostedSites: [{ id: "s1", name: "Site One", status: "ready" }],
        peerHosts: [PEER_HOST],
        s3Targets: [{ id: "bt_1", name: "Offsite S3", enabled: true }],
        csrfToken: "csrf",
        m: en,
      }),
    );
    expect(drainingHtml).toContain(en.admin.hosts.drain.drainingNotice);
    expect(drainingHtml).toContain(`</svg>${en.admin.hosts.drain.drainButton}</button>`);
    expect(drainingHtml).toContain(`</svg>${en.admin.hosts.drain.resumeButton}</button>`);

    const offlineHtml = renderHtml(
      createElement(HostDrainPanel, {
        host: makeHost({ status: "offline" }),
        hostedSites: [],
        peerHosts: [PEER_HOST],
        s3Targets: [],
        csrfToken: "csrf",
        m: en,
      }),
    );
    expect(offlineHtml).toContain(en.admin.hosts.drain.notDrainableHint);
  });

  it("submits drain request, renders OperationTimeline, and maps no_drain_target_available", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      HostDrainPanel,
      {
        host: makeHost({ status: "ready" }),
        hostedSites: [{ id: "s1", name: "Site One", status: "ready" }],
        peerHosts: [PEER_HOST],
        s3Targets: [{ id: "bt_1", name: "Offsite S3", enabled: true }],
        csrfToken: "csrf-drain",
        m: en,
      },
      en,
    );

    const drainTrigger = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.hosts.drain.drainButton,
    );
    (drainTrigger!.props.onClick as () => void)();
    mounted.render();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            details: [
              {
                field: "targetHostId",
                reason: "no_drain_target_available",
                message: "No peer available.",
              },
            ],
          },
        },
        422,
      ),
    );

    const firstForm = els(mounted.tree).find((el) => el.type === "form");
    await (firstForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    const errorAlert = els(mounted.tree).find((el) => el.type === AdminApiErrorAlert && el.props.error);
    expect((errorAlert!.props.error as { message: string }).message).toBe(
      en.admin.hosts.errors.no_drain_target_available,
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            operationId: "op_drain_42",
            status: "queued",
            hostId: "host_1",
            hostedSiteCount: 1,
          },
        },
        202,
      ),
    );

    const secondForm = els(mounted.tree).find((el) => el.type === "form");
    await (secondForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/hosts/host_1/drain",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-drain",
          "Idempotency-Key": expect.any(String),
        }),
        body: "{}",
      }),
    );

    const timeline = els(mounted.tree).find((el) => el.type === OperationTimeline);
    expect(timeline).toBeDefined();
    expect(timeline!.props.operationId).toBe("op_drain_42");
    expect(timeline!.props.pollUrl).toBe("/api/bff/hosts/host_1/operations/op_drain_42");
    mounted.unmount();
  });

  it("excludes peer hosts from other clusters when opening the drain dialog", () => {
    const sameClusterPeer = makeHost({
      id: "host_same",
      name: "Same Cluster Peer",
      hostname: "same-cluster.example.test",
      clusterId: "cluster_a",
    });
    const otherClusterPeer = makeHost({
      id: "host_other",
      name: "Other Cluster Peer",
      hostname: "other-cluster.example.test",
      clusterId: "cluster_b",
    });
    const unclusteredPeer = makeHost({
      id: "host_none",
      name: "Unclustered Peer",
      hostname: "unclustered.example.test",
      clusterId: undefined,
    });

    const mounted = mountWithHooks(
      HostDrainPanel,
      {
        host: makeHost({ id: "host_1", status: "ready", clusterId: "cluster_a" }),
        hostedSites: [{ id: "s1", name: "Site One", status: "ready" }],
        peerHosts: [sameClusterPeer, otherClusterPeer, unclusteredPeer],
        s3Targets: [{ id: "bt_1", name: "Offsite S3", enabled: true }],
        csrfToken: "csrf-drain",
        m: en,
      },
      en,
    );

    const drainTrigger = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.hosts.drain.drainButton,
    );
    (drainTrigger!.props.onClick as () => void)();
    mounted.render();

    const optionValues = els(mounted.tree)
      .filter((el) => el.type === "option")
      .map((el) => el.props.value);
    expect(optionValues).toContain("host_same");
    expect(optionValues).not.toContain("host_other");
    expect(optionValues).not.toContain("host_none");
    mounted.unmount();
  });

  it("resumes a drained host through POST /api/admin/hosts/[hostId]/resume", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ data: makeHost({ status: "ready" }) }, 200),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      HostDrainPanel,
      {
        host: makeHost({ status: "drained" }),
        hostedSites: [],
        peerHosts: [PEER_HOST],
        s3Targets: [],
        csrfToken: "csrf-resume",
        m: en,
      },
      en,
    );

    const resumeTrigger = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.hosts.drain.resumeButton,
    );
    (resumeTrigger!.props.onClick as () => void)();
    mounted.render();

    const confirmBtn = els(mounted.tree).find(
      (el) =>
        el.type === Button &&
        textOf(el) === en.admin.hosts.drain.confirmResume &&
        el.props.variant !== "outline",
    );
    await (confirmBtn!.props.onClick as () => Promise<void>)();
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/hosts/host_1/resume",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-resume",
          "Idempotency-Key": expect.any(String),
        }),
        body: "{}",
      }),
    );
    expect(router.refresh).toHaveBeenCalled();
    expect(
      els(mounted.tree).some(
        (el) => el.type === Alert && textOf(el).includes(en.admin.hosts.drain.resumedNotice),
      ),
    ).toBe(true);
    mounted.unmount();
  });
});

describe("M3-B site managed-services BFF routes, external rotate credentials, active-active UI, and external managed services UI", () => {
  const EXTERNAL_DB: ManagedServiceDto = {
    id: "msvc_ext_db",
    organizationId: "org_1",
    clusterId: "cluster_default",
    nodePoolId: null,
    kind: "mariadb-ha",
    mode: "external",
    externalConfig: { databaseName: "appdb", tlsRequired: true },
    name: "ext-mariadb",
    haTier: "active-active",
    status: "ready",
    endpointHost: "db.provider.example",
    endpointPort: 3306,
    fencingEpoch: 1,
    credentialVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };

  const EXTERNAL_S3: ManagedServiceDto = {
    id: "msvc_ext_s3",
    organizationId: "org_1",
    clusterId: "cluster_default",
    nodePoolId: null,
    kind: "s3-ha",
    mode: "external",
    externalConfig: { bucket: "site-media", region: "eu-central-1", forcePathStyle: true },
    name: "ext-s3",
    haTier: "active-active",
    status: "ready",
    endpointHost: "s3.provider.example",
    endpointPort: 443,
    fencingEpoch: 1,
    credentialVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };

  const AVAILABILITY_ACTIVE: SiteAvailabilityDto = {
    ...AVAILABILITY_SINGLE,
    haTier: "active-active",
    bindings: [
      {
        id: "sbind_1",
        siteId: "site_1",
        managedServiceId: EXTERNAL_DB.id,
        managedServiceName: EXTERNAL_DB.name,
        managedServiceKind: EXTERNAL_DB.kind,
        managedServiceMode: "external",
        organizationId: "org_1",
        envPrefix: "EXT_MARIADB",
        credentialVersion: 1,
        createdAt: NOW,
      },
    ],
    eligibleExternalServices: [EXTERNAL_DB, EXTERNAL_S3],
    replicas: [
      {
        id: "srep_0",
        siteId: "site_1",
        organizationId: "org_1",
        hostId: "host_1",
        hostname: "worker-1.example.test",
        faultDomainId: "fd_milan",
        faultDomainName: "EU Milan",
        replicaIndex: 0,
        role: "primary",
        status: "running",
        fencingEpoch: 3,
        wireguardIp: "10.200.0.11",
        publishedPort: 8081,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: "srep_1",
        siteId: "site_1",
        organizationId: "org_1",
        hostId: "host_2",
        hostname: "worker-2.example.test",
        faultDomainId: "fd_frankfurt",
        faultDomainName: "EU Frankfurt",
        replicaIndex: 1,
        role: "active",
        status: "fenced",
        fencingEpoch: 2,
        wireguardIp: "10.200.0.12",
        publishedPort: 8082,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };

  it("GET/POST /api/admin/sites/[siteId]/managed-services and DELETE .../[managedServiceId] validate and forward upstream", async () => {
    const badGet = await siteManagedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/admin/sites/bad%2Fid/managed-services", "GET"),
      { params: Promise.resolve({ siteId: "bad/id" }) },
    );
    expect(badGet.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: AVAILABILITY_ACTIVE.bindings } });
    const okGet = await siteManagedServicesRoute.GET(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/managed-services", "GET"),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okGet.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/managed-services",
      expect.objectContaining({ method: "GET", timeoutMs: 20_000 }),
    );

    const badPost = await siteManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/managed-services", "POST", {
        headers: { "Idempotency-Key": "idem-bind-bad" },
        body: { managedServiceId: "" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(badPost.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 201, data: { data: AVAILABILITY_ACTIVE.bindings![0] } });
    const okPost = await siteManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/managed-services", "POST", {
        headers: { "Idempotency-Key": "idem-bind-ok" },
        body: { managedServiceId: "msvc_ext_s3", envPrefix: "EXT_S3" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okPost.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/managed-services",
      expect.objectContaining({ method: "POST", timeoutMs: 20_000, idempotencyKey: "idem-bind-ok" }),
    );

    const badDel = await siteManagedServiceItemRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/managed-services/..", "DELETE", {
        headers: { "Idempotency-Key": "idem-del-bad" },
      }),
      { params: Promise.resolve({ siteId: "site_1", managedServiceId: ".." }) },
    );
    expect(badDel.status).toBe(400);

    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 204, data: undefined });
    const okDel = await siteManagedServiceItemRoute.DELETE(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/managed-services/msvc_ext_db", "DELETE", {
        headers: { "Idempotency-Key": "idem-del-ok" },
      }),
      { params: Promise.resolve({ siteId: "site_1", managedServiceId: "msvc_ext_db" }) },
    );
    expect(okDel.status).toBe(204);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/managed-services/msvc_ext_db",
      expect.objectContaining({ method: "DELETE", timeoutMs: 20_000, idempotencyKey: "idem-del-ok" }),
    );
  });

  it("POST /api/admin/sites/[siteId]/external-managed-services validates path segment and body and forwards upstream", async () => {
    const badSeg = await siteExternalManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/bad%2Fid/external-managed-services", "POST", {
        headers: { "Idempotency-Key": "idem-ext-bad-seg" },
        body: {},
      }),
      { params: Promise.resolve({ siteId: "bad/id" }) },
    );
    expect(badSeg.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const badBody = await siteExternalManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/external-managed-services", "POST", {
        headers: { "Idempotency-Key": "idem-ext-bad-body" },
        body: { kind: "mariadb-ha", mode: "external", name: "" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(badBody.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();

    const validBody = {
      clusterId: "cluster_default",
      kind: "mariadb-ha" as const,
      mode: "external" as const,
      name: "ext-wp-db",
      external: {
        endpointHost: "db.wp.example",
        endpointPort: 3306,
        databaseName: "wordpress",
        username: "wp_user",
        password: "top-secret-db-pass",
        tlsRequired: true,
      },
    };
    fetchUpstream.mockResolvedValueOnce({
      ok: true,
      status: 201,
      data: { data: EXTERNAL_DB },
    });
    const okPost = await siteExternalManagedServicesRoute.POST(
      makeRequest("http://localhost:3000/api/admin/sites/site_1/external-managed-services", "POST", {
        headers: { "Idempotency-Key": "idem-ext-ok" },
        body: validBody,
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(okPost.status).toBe(201);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/admin/sites/site_1/external-managed-services",
      expect.objectContaining({
        method: "POST",
        timeoutMs: 20_000,
        idempotencyKey: "idem-ext-ok",
        body: validBody,
      }),
    );
  });

  it("POST /api/bff/orgs/[orgId]/managed-services/[serviceId]/rotate-credentials accepts empty, {}, and external credential payloads", async () => {
    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { ...EXTERNAL_DB, credentialVersion: 2 } } });
    const emptyRes = await rotateManagedCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_ext_db/rotate-credentials", "POST", {
        headers: { "Idempotency-Key": "idem-rot-empty" },
      }),
      { params: Promise.resolve({ orgId: "org_1", serviceId: "msvc_ext_db" }) },
    );
    expect(emptyRes.status).toBe(200);

    fetchUpstream.mockResolvedValueOnce({ ok: true, status: 200, data: { data: { ...EXTERNAL_DB, credentialVersion: 3 } } });
    const extRes = await rotateManagedCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_ext_db/rotate-credentials", "POST", {
        headers: { "Idempotency-Key": "idem-rot-ext" },
        body: { username: "app_v2", password: "rotated-secret-value" },
      }),
      { params: Promise.resolve({ orgId: "org_1", serviceId: "msvc_ext_db" }) },
    );
    expect(extRes.status).toBe(200);
    expect(fetchUpstream).toHaveBeenLastCalledWith(
      "v1/organizations/org_1/managed-services/msvc_ext_db/rotate-credentials",
      expect.objectContaining({
        method: "POST",
        idempotencyKey: "idem-rot-ext",
        body: { username: "app_v2", password: "rotated-secret-value" },
      }),
    );

    const badExt = await rotateManagedCredsRoute.POST(
      makeRequest("http://localhost:3000/api/bff/orgs/org_1/managed-services/msvc_ext_db/rotate-credentials", "POST", {
        headers: { "Idempotency-Key": "idem-rot-bad" },
        body: { extraField: "nope" },
      }),
      { params: Promise.resolve({ orgId: "org_1", serviceId: "msvc_ext_db" }) },
    );
    expect(badExt.status).toBe(400);
  });

  it("SiteAvailabilityPanel renders active-active tier, replicas table, and handles external bind/unbind with refusal mapping", async () => {
    const html = renderHtml(
      createElement(SiteAvailabilityPanel, {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: AVAILABILITY_ACTIVE,
        csrfToken: "csrf-aa",
        m: en,
      }),
    );
    expect(html).toContain(en.admin.sites.availability.tiers["active-active"]);
    expect(html).toContain(en.admin.sites.availability.moveDisabledActiveActive);
    expect(html).toMatch(
      new RegExp(`<button[^>]*disabled=""[^>]*>[\\s\\S]*?${en.admin.sites.move.button}`),
    );
    expect(html).toContain(en.admin.sites.availability.externalServicesTitle);
    expect(html).toContain("ext-mariadb");
    expect(html).toContain("EXT_MARIADB");
    expect(html).toContain(en.admin.sites.availability.replicasTitle);
    expect(html).toContain('href="/admin/hosts/host_2"');
    expect(html).toContain("EU Frankfurt");
    expect(html).toContain(en.admin.sites.availability.replicaStatuses.fenced);

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      SiteAvailabilityPanel,
      {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: AVAILABILITY_ACTIVE,
        csrfToken: "csrf-aa",
        m: en,
      },
      en,
    );

    // Open Configure drawer and verify active-active requirements alert renders.
    const configureBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.availability.configure,
    );
    (configureBtn!.props.onClick as () => void)();
    mounted.render();
    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          el.props.variant === "warn" &&
          textOf(el).includes(en.admin.sites.availability.activeActiveHintTitle),
      ),
    ).toBe(true);

    // Bind unbound external S3 service.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            id: "sbind_2",
            siteId: "site_1",
            managedServiceId: EXTERNAL_S3.id,
            managedServiceName: EXTERNAL_S3.name,
            managedServiceKind: EXTERNAL_S3.kind,
            managedServiceMode: "external",
            organizationId: "org_1",
            envPrefix: "EXT_S3",
            credentialVersion: 1,
            createdAt: NOW,
          },
        },
        201,
      ),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: AVAILABILITY_ACTIVE }, 200));

    const bindBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.availability.bind,
    );
    expect(bindBtn).toBeDefined();
    await (bindBtn!.props.onClick as () => void)();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    mounted.render();

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/admin/sites/site_1/managed-services",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-aa",
          "Idempotency-Key": expect.any(String),
        }),
        body: JSON.stringify({ managedServiceId: EXTERNAL_S3.id }),
      }),
    );

    // Unbind blocked by active_active_requires_external_services.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            details: [{ reason: "active_active_requires_external_services" }],
          },
        },
        422,
      ),
    );

    const unbindBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.availability.unbind,
    );
    expect(unbindBtn).toBeDefined();
    await (unbindBtn!.props.onClick as () => void)();
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/admin/sites/site_1/managed-services/msvc_ext_db",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({
          "X-CSRF-Token": "csrf-aa",
          "Idempotency-Key": expect.any(String),
        }),
      }),
    );
    const errorAlert = els(mounted.tree).find((el) => el.type === AdminApiErrorAlert && el.props.error);
    expect((errorAlert!.props.error as { message: string }).message).toBe(
      en.admin.hosts.errors.active_active_requires_external_services,
    );
    mounted.unmount();
  });

  it("ManagedServicesPanel renders External mode fields, clears write-only secrets on submit, and opens external rotate dialog", async () => {
    const html = renderHtml(
      createElement(ManagedServicesPanel, {
        orgId: "org_1",
        csrfToken: "csrf-ext",
        initialServices: [EXTERNAL_DB, EXTERNAL_S3],
      }),
    );
    expect(html).toContain(en.apps.managedServices.modes.external);

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      ManagedServicesPanel,
      {
        orgId: "org_1",
        csrfToken: "csrf-ext",
        initialServices: [EXTERNAL_DB],
      },
      en,
    );

    // 1. Open Provision Drawer, switch to external mode, verify guided DB fields, submit & confirm password clears.
    const provisionBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el).includes(en.apps.managedServices.provision),
    );
    (provisionBtn!.props.onClick as () => void)();
    mounted.render();

    const modeSelect = els(mounted.tree).find(
      (el) => el.type === NativeSelect && typeof el.props.id === "string" && el.props.id.endsWith("-mode"),
    );
    expect(modeSelect).toBeDefined();
    (modeSelect!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "external" },
    });
    mounted.render();

    const kindSelect = els(mounted.tree).find(
      (el) => el.type === NativeSelect && typeof el.props.id === "string" && el.props.id.endsWith("-kind"),
    );
    expect(kindSelect).toBeDefined();
    (kindSelect!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "s3-ha" },
    });
    mounted.render();
    expect(
      els(mounted.tree).some(
        (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-ext-bucket"),
      ),
    ).toBe(true);
    expect(
      els(mounted.tree).some(
        (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-ext-secret-key") && el.props.type === "password",
      ),
    ).toBe(true);
    (kindSelect!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "postgres-ha" },
    });
    mounted.render();

    const setInput = (suffix: string, value: string) => {
      const input = els(mounted.tree).find(
        (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith(suffix),
      );
      expect(input, suffix).toBeDefined();
      (input!.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value } });
    };

    setInput("-name", "ext-pg-main");
    setInput("-ext-host", "pg.provider.example");
    setInput("-ext-db", "main_db");
    setInput("-ext-user", "db_user");
    setInput("-ext-pass", "super-secret-pw");
    mounted.render();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            ...EXTERNAL_DB,
            id: "msvc_ext_pg",
            kind: "postgres-ha",
            name: "ext-pg-main",
            endpointHost: "pg.provider.example",
            endpointPort: 5432,
          },
        },
        201,
      ),
    );

    const form = els(mounted.tree).find((el) => el.type === "form");
    await (form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(sentPayload).toMatchObject({
      kind: "postgres-ha",
      mode: "external",
      name: "ext-pg-main",
      external: {
        endpointHost: "pg.provider.example",
        endpointPort: 5432,
        databaseName: "main_db",
        username: "db_user",
        password: "super-secret-pw",
        tlsRequired: true,
      },
    });

    // 2. Open Rotate credentials dialog on external DB -> enter new credentials -> submit.
    const rotateItem = els(mounted.tree).find(
      (el) => el.type === RowActionsItem && textOf(el).includes(en.apps.managedServices.rotateCredentials),
    );
    expect(rotateItem).toBeDefined();
    (rotateItem!.props.onSelect as () => void)();
    mounted.render();

    const rotatePass = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-pass"),
    );
    expect(rotatePass).toBeDefined();
    expect(rotatePass!.props.type).toBe("password");
    setInput("-rotate-user", "db_user_v2");
    setInput("-rotate-pass", "new-secret-pw");
    mounted.render();

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { ...EXTERNAL_DB, credentialVersion: 2 } }, 200));

    // Provision Drawer cleared its password immediately on submit.
    const clearedExtPass = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-ext-pass"),
    );
    expect(clearedExtPass?.props.value).toBe("");

    const rotateForm = els(mounted.tree).find(
      (el) =>
        el.type === "form" &&
        els(el).some(
          (child) => child.type === Input && typeof child.props.id === "string" && child.props.id.endsWith("-rotate-pass"),
        ),
    );
    expect(rotateForm).toBeDefined();
    await (rotateForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    mounted.render();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/bff/orgs/org_1/managed-services/msvc_ext_db/rotate-credentials",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ username: "db_user_v2", password: "new-secret-pw" }),
      }),
    );
    expect(renderHtml(mounted.tree)).toContain("v2");

    // Reopen rotate dialog and verify previous password was cleared.
    const rotateAgain = els(mounted.tree).find(
      (el) => el.type === RowActionsItem && textOf(el).includes(en.apps.managedServices.rotateCredentials),
    );
    (rotateAgain!.props.onSelect as () => void)();
    mounted.render();
    const clearedRotatePass = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-pass"),
    );
    expect(clearedRotatePass?.props.value).toBe("");
    mounted.unmount();
  });

  it("SiteAvailabilityPanel disables Move for active-active, registers an external service via Drawer, clears secrets, and refreshes availability", async () => {
    const withCluster: SiteAvailabilityDto = {
      ...AVAILABILITY_ACTIVE,
      clusterId: "cluster_default",
    };

    const htmlWithoutCluster = renderHtml(
      createElement(SiteAvailabilityPanel, {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: { ...AVAILABILITY_ACTIVE, organizationId: "org_1" },
        csrfToken: "csrf-aa",
        m: en,
      }),
    );
    expect(htmlWithoutCluster).not.toContain(en.admin.sites.availability.registerExternalButton);

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      SiteAvailabilityPanel,
      {
        siteId: "site_1",
        siteName: "Main Site",
        initialAvailability: withCluster,
        csrfToken: "csrf-reg",
        m: en,
      },
      en,
    );

    const moveBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.move.button,
    );
    expect(moveBtn?.props.disabled).toBe(true);

    const registerBtn = els(mounted.tree).find(
      (el) => el.type === Button && textOf(el) === en.admin.sites.availability.registerExternalButton,
    );
    expect(registerBtn).toBeDefined();
    (registerBtn!.props.onClick as () => void)();
    mounted.render();

    const setField = (suffix: string, value: string) => {
      const input = els(mounted.tree).find(
        (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith(suffix),
      );
      expect(input, suffix).toBeDefined();
      (input!.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value } });
    };

    setField("-reg-ext-name", "ext-wp-db");
    setField("-reg-ext-host", "db.wp.example");
    setField("-reg-ext-db", "wordpress");
    setField("-reg-ext-user", "wp_user");
    setField("-reg-ext-pass", "top-secret-db-pass");
    mounted.render();

    // First submit returns 422 so the drawer stays open and we can verify secrets cleared immediately.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: "Duplicate name",
          },
        },
        422,
      ),
    );
    const firstForm = els(mounted.tree).find(
      (el) =>
        el.type === "form" &&
        els(el).some(
          (child) => child.type === Input && typeof child.props.id === "string" && child.props.id.endsWith("-reg-ext-pass"),
        ),
    );
    expect(firstForm).toBeDefined();
    await (firstForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    const passAfterSubmit = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-reg-ext-pass"),
    );
    expect(passAfterSubmit?.props.value).toBe("");

    // Re-enter secret and submit successfully -> refreshes availability.
    const createdService: ManagedServiceDto = {
      ...EXTERNAL_DB,
      id: "msvc_wp_new",
      name: "ext-wp-db",
      endpointHost: "db.wp.example",
    };
    setField("-reg-ext-pass", "top-secret-db-pass-2");
    mounted.render();
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: createdService }, 201));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          data: {
            ...withCluster,
            eligibleExternalServices: [...(withCluster.eligibleExternalServices ?? []), createdService],
          },
        },
        200,
      ),
    );

    const secondForm = els(mounted.tree).find(
      (el) =>
        el.type === "form" &&
        els(el).some(
          (child) => child.type === Input && typeof child.props.id === "string" && child.props.id.endsWith("-reg-ext-pass"),
        ),
    );
    await (secondForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    mounted.render();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/admin/sites/site_1/external-managed-services",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-CSRF-Token": "csrf-reg",
          "Idempotency-Key": expect.any(String),
        }),
      }),
    );
    const postedBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
    expect(postedBody).toMatchObject({
      clusterId: "cluster_default",
      kind: "mariadb-ha",
      name: "ext-wp-db",
      mode: "external",
      external: {
        endpointHost: "db.wp.example",
        endpointPort: 3306,
        databaseName: "wordpress",
        username: "wp_user",
        password: "top-secret-db-pass-2",
        tlsRequired: true,
      },
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/admin/sites/site_1/availability",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          textOf(el).includes(
            en.admin.sites.availability.registerExternalSuccess.replace("{name}", "ext-wp-db"),
          ),
      ),
    ).toBe(true);
    mounted.unmount();
  });

  it("ManagedServicesPanel blocks incomplete external rotation pairs without clearing inputs or calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountWithHooks(
      ManagedServicesPanel,
      {
        orgId: "org_1",
        csrfToken: "csrf-rot",
        initialServices: [EXTERNAL_S3, EXTERNAL_DB],
      },
      en,
    );

    const rotateItems = els(mounted.tree).filter(
      (el) => el.type === RowActionsItem && textOf(el).includes(en.apps.managedServices.rotateCredentials),
    );
    expect(rotateItems.length).toBeGreaterThanOrEqual(2);

    // S3 external rotation: accessKeyId without secretKey must fail validation and retain typed accessKeyId.
    (rotateItems[0]!.props.onSelect as () => void)();
    mounted.render();

    const accessInput = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-access-key"),
    );
    expect(accessInput).toBeDefined();
    (accessInput!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "AKIA_PARTIAL" },
    });
    mounted.render();

    const s3Form = els(mounted.tree).find(
      (el) =>
        el.type === "form" &&
        els(el).some(
          (child) =>
            child.type === Input &&
            typeof child.props.id === "string" &&
            child.props.id.endsWith("-rotate-access-key"),
        ),
    );
    expect(s3Form).toBeDefined();
    await (s3Form!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).not.toHaveBeenCalled();
    const retainedAccess = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-access-key"),
    );
    expect(retainedAccess?.props.value).toBe("AKIA_PARTIAL");
    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          textOf(el).includes(en.apps.managedServices.externalSecretKeyRequired),
      ),
    ).toBe(true);

    // DB external rotation: username without password must fail validation and retain typed username.
    (rotateItems[1]!.props.onSelect as () => void)();
    mounted.render();
    const userInput = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-user"),
    );
    expect(userInput).toBeDefined();
    (userInput!.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "partial_user" },
    });
    mounted.render();

    const dbForm = els(mounted.tree).find(
      (el) =>
        el.type === "form" &&
        els(el).some(
          (child) =>
            child.type === Input &&
            typeof child.props.id === "string" &&
            child.props.id.endsWith("-rotate-pass"),
        ),
    );
    expect(dbForm).toBeDefined();
    await (dbForm!.props.onSubmit as (ev: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flush();
    mounted.render();

    expect(fetchMock).not.toHaveBeenCalled();
    const retainedUser = els(mounted.tree).find(
      (el) => el.type === Input && typeof el.props.id === "string" && el.props.id.endsWith("-rotate-user"),
    );
    expect(retainedUser?.props.value).toBe("partial_user");
    expect(
      els(mounted.tree).some(
        (el) =>
          el.type === Alert &&
          textOf(el).includes(en.apps.managedServices.externalPasswordRequired),
      ),
    ).toBe(true);

    mounted.unmount();
  });

  it("resolveAdminApiError maps top-level STALE_FENCING_EPOCH cleanly in EN and IT", () => {
    const payload = { error: { code: "STALE_FENCING_EPOCH", message: "Stale epoch" } };
    expect(resolveAdminApiError(en, payload).message).toBe(en.errors.STALE_FENCING_EPOCH);
    expect(resolveAdminApiError(itMsgs, payload).message).toBe(itMsgs.errors.STALE_FENCING_EPOCH);
  });
});
