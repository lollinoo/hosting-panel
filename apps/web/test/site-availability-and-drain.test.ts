import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostDto,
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
import * as moveRoute from "@/app/api/admin/sites/[siteId]/move/route";
import * as drainRoute from "@/app/api/admin/hosts/[hostId]/drain/route";
import * as resumeRoute from "@/app/api/admin/hosts/[hostId]/resume/route";
import { AdminApiErrorAlert } from "@/components/admin/admin-api-error-alert";
import { HostDrainPanel } from "@/components/admin/host-drain-panel";
import {
  MoveSiteDialog,
  SiteAvailabilityPanel,
} from "@/components/admin/site-availability-panel";
import { OperationTimeline } from "@/components/shared/operation-timeline";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { en } from "@/i18n/en";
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
        body: { haTier: "active-active" },
      }),
      { params: Promise.resolve({ siteId: "site_1" }) },
    );
    expect(badPut.status).toBe(400);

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
