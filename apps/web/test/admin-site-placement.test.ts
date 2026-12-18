import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminAppStacksDto, AdminSiteDto, CustomerSiteTypeDto, HostDto, NodePoolDto } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { format, type Messages } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const push = vi.fn();
const refresh = vi.fn();
const keyedSend = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
  usePathname: () => "/admin/sites",
}));
vi.mock("@/lib/keyed-send", () => ({ keyedSend: (...a: unknown[]) => keyedSend(...a) }));
// Render Radix Dialog inline when open so static markup and hook-runtime tests can inspect form controls.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h, Fragment } = await import("react");
  const part = (tag: string) => ({ children }: { children?: React.ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? h(Fragment, null, children) : null),
    DialogTrigger: ({ children }: { children?: React.ReactNode }) => h(Fragment, null, children),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import { AdminNewSite } from "@/components/admin/admin-new-site";
import { CreateSiteForCustomerDialog } from "@/components/admin/create-site-for-customer-dialog";
import {
  SitePlacementSelect,
  activePlacementPools,
  formatSitePlacementSummary,
  isSitePlacementError,
  parseSitePlacementValue,
  schedulableWorkerHosts,
  shouldShowSitePlacement,
} from "@/components/admin/site-placement-select";
import { SitesTable } from "@/components/admin/sites-table";
import { SiteForm, type SiteFormBody } from "@/components/customer/site-form";
import { SiteWizard, siteWizardErrorStep, type SiteWizardSubmitResult } from "@/components/customer/site-wizard";

type Stack = AdminAppStacksDto["stacks"][number];

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;

const NOW = "2026-12-01T10:00:00.000Z";

const makeHost = (over: Partial<HostDto> = {}): HostDto => ({
  id: "host_1",
  name: "Primary",
  hostname: "cp-01.example.test",
  ipv4Address: "203.0.113.10",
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
  nodeRoles: ["control-plane", "worker"],
  transportMode: "local-uds",
  enrollmentStatus: "enrolled",
  tunnelConnected: true,
  ...over,
});

const makePool = (over: Partial<NodePoolDto> = {}): NodePoolDto => ({
  id: "pool_1",
  clusterId: "cluster_1",
  name: "Milan Dedicated",
  slug: "milan-dedicated",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

const makeSite = (id: string, over: Partial<AdminSiteDto> = {}): AdminSiteDto =>
  ({
    id,
    organizationId: "org_acme",
    hostAllocationId: "alloc_1",
    name: `wp-${id}`,
    slug: `wp-${id}`,
    status: "ready",
    siteType: "wordpress",
    primaryDomain: `${id}.example.test`,
    owner: { organizationId: "org_acme", name: "Acme" },
    phpVersion: "8.4",
    template: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }) as AdminSiteDto;

const makeStack = (id: string): Stack => ({
  id,
  name: `app-${id}`,
  organizationName: "Beta",
  templateId: "atpl_app",
  templateName: "Notes",
  versionNumber: 2,
  status: "running",
  primaryHostname: `${id}.apps.example.test`,
  olderSettings: false,
});

const CUSTOMERS = [
  {
    organizationId: "org_acme",
    name: "Acme",
    ownerEmail: "owner@acme.test",
    siteCount: 0,
    maxSites: null,
    appStackCount: 0,
    maxAppStacks: null,
    maxCpuMilli: null,
    maxMemoryBytes: null,
    usedCpuMilli: null,
    usedMemoryBytes: null,
  },
];

const SITE_TYPE: CustomerSiteTypeDto = {
  id: "stpl_wp",
  name: "WordPress",
  description: null,
  module: "wordpress",
  phpVersions: ["8.3", "8.4"],
  defaultPhpVersion: "8.4",
  parameters: [],
};

const FORM_BODY: SiteFormBody = {
  name: "Hotel Bellavista",
  domain: "hotel.example.test",
  includeWww: false,
  title: "Hotel Bellavista",
  adminUser: "admin_hotel",
  adminEmail: "admin@hotel.example.test",
  adminPassword: "a-very-strong-password-123",
  phpVersion: "8.4",
};

const renderHtml = (m: Messages, node: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })).replace(/&#x27;/g, "'");

describe("site placement pure helpers", () => {
  const cpWorker = makeHost({ id: "h_cp", hostname: "b-cp.example.test", nodeRoles: ["control-plane", "worker"] });
  const workerOnline = makeHost({
    id: "h_w1",
    hostname: "a-worker.example.test",
    nodeRoles: ["worker"],
    transportMode: "remote-outbound",
    tunnelConnected: true,
  });
  const workerOffline = makeHost({
    id: "h_w2",
    hostname: "c-worker.example.test",
    nodeRoles: ["worker"],
    transportMode: "remote-outbound",
    tunnelConnected: false,
  });
  const revoked = makeHost({ id: "h_rev", hostname: "revoked.example.test", enrollmentStatus: "revoked", nodeRoles: ["worker"] });
  const pending = makeHost({ id: "h_pend", hostname: "pending.example.test", enrollmentStatus: "pending", nodeRoles: ["worker"] });
  const unstated = makeHost({ id: "h_none", hostname: "unstated.example.test", enrollmentStatus: undefined, nodeRoles: ["worker"] });
  const draining = makeHost({ id: "h_dr", hostname: "drained.example.test", status: "drained", nodeRoles: ["worker"] });
  const edgeOnly = makeHost({ id: "h_edge", hostname: "edge.example.test", nodeRoles: ["edge"] });
  const legacyNoRoles = makeHost({ id: "h_leg", hostname: "legacy.example.test", nodeRoles: undefined });

  it("filters and sorts schedulable worker hosts deterministically by hostname (strictly enrolled only)", () => {
    const hosts = [cpWorker, workerOffline, revoked, pending, unstated, draining, edgeOnly, legacyNoRoles, workerOnline];
    expect(schedulableWorkerHosts(hosts).map((h) => h.id)).toEqual(["h_w1", "h_cp", "h_w2"]);
  });

  it("filters and sorts active placement pools deterministically by name", () => {
    const pools = [
      makePool({ id: "p_z", name: "Zurich Pool", status: "active" }),
      makePool({ id: "p_d", name: "Disabled Pool", status: "disabled" }),
      makePool({ id: "p_r", name: "Draining Pool", status: "draining" }),
      makePool({ id: "p_a", name: "Alpha Pool", status: "active" }),
    ];
    expect(activePlacementPools(pools).map((p) => p.id)).toEqual(["p_a", "p_z"]);
  });

  it("shows placement selector only when at least two schedulable worker hosts exist", () => {
    expect(shouldShowSitePlacement([])).toBe(false);
    expect(shouldShowSitePlacement([cpWorker])).toBe(false);
    expect(shouldShowSitePlacement([cpWorker, revoked, pending, unstated, draining, edgeOnly, legacyNoRoles])).toBe(false);
    expect(shouldShowSitePlacement([cpWorker, workerOnline])).toBe(true);
    expect(shouldShowSitePlacement([cpWorker, workerOnline, workerOffline])).toBe(true);
  });

  it("parses placement values cleanly without emitting empty strings or both keys", () => {
    expect(parseSitePlacementValue("")).toEqual({});
    expect(parseSitePlacementValue("   ")).toEqual({});
    expect(parseSitePlacementValue("host:h_w1")).toEqual({ hostId: "h_w1" });
    expect(parseSitePlacementValue("pool:p_a")).toEqual({ nodePoolId: "p_a" });
    expect(parseSitePlacementValue("host:")).toEqual({});
    expect(parseSitePlacementValue("pool:   ")).toEqual({});
    expect(parseSitePlacementValue("invalid:xyz")).toEqual({});
  });

  it("formats placement summary labels for automatic, host, pool, and unknown ids", () => {
    const hosts = [cpWorker, workerOnline];
    const pools = [makePool({ id: "p_a", name: "Alpha Pool" })];
    expect(formatSitePlacementSummary("", hosts, pools, en.admin.sites.placementAuto)).toBe(en.admin.sites.placementAuto);
    expect(formatSitePlacementSummary("host:h_w1", hosts, pools, en.admin.sites.placementAuto)).toBe("a-worker.example.test");
    expect(formatSitePlacementSummary("host:missing", hosts, pools, en.admin.sites.placementAuto)).toBe("missing");
    expect(formatSitePlacementSummary("pool:p_a", hosts, pools, en.admin.sites.placementAuto)).toBe("Alpha Pool");
    expect(formatSitePlacementSummary("pool:missing", hosts, pools, en.admin.sites.placementAuto)).toBe("missing");
  });

  it("identifies placement error codes, fields, and reasons without catching unrelated refusals", () => {
    expect(isSitePlacementError("NODE_TUNNEL_OFFLINE", [])).toBe(true);
    expect(isSitePlacementError("DEDICATED_HOST_OCCUPIED", [])).toBe(true);
    expect(isSitePlacementError("SHARED_MODE_GATED", [])).toBe(true);
    expect(isSitePlacementError("HOST_POLICY_DENIED", [])).toBe(true);
    expect(isSitePlacementError("NOT_FOUND", [{ field: "hostId", reason: "host_not_found" }])).toBe(true);
    expect(isSitePlacementError("NOT_FOUND", [{ reason: "node_pool_not_found" }])).toBe(true);
    expect(isSitePlacementError("VALIDATION_ERROR", [{ field: "nodePoolId", reason: "pool_no_eligible_hosts" }])).toBe(true);
    expect(isSitePlacementError("DOMAIN_CONFLICT", [{ field: "domain", reason: "domain_held" }])).toBe(false);
    expect(isSitePlacementError("VALIDATION_ERROR", [{ field: "name", reason: "too_small" }])).toBe(false);
    expect(isSitePlacementError("NOT_FOUND", [{ reason: "template_unavailable" }])).toBe(false);
  });
});

describe("SitePlacementSelect markup", () => {
  const hosts = [
    makeHost({ id: "h_local", hostname: "local-01.example.test", transportMode: "local-uds", tunnelConnected: false }),
    makeHost({ id: "h_online", hostname: "worker-01.example.test", transportMode: "remote-outbound", tunnelConnected: true }),
    makeHost({ id: "h_offline", hostname: "worker-02.example.test", transportMode: "remote-outbound", tunnelConnected: false }),
  ];
  const pools = [
    makePool({ id: "p_1", name: "Dedicated EU", status: "active" }),
    makePool({ id: "p_2", name: "Draining EU", status: "draining" }),
  ];

  it.each(LOCALES)("renders optgroups, offline tag only for disconnected remote nodes, and hint/error states (%s)", (_l, m) => {
    const t = m.admin.sites;
    const okHtml = renderHtml(
      m,
      createElement(SitePlacementSelect, {
        id: "create-placement",
        value: "",
        onChange: () => {},
        hosts,
        nodePools: pools,
      }),
    );
    expect(okHtml).toContain(`for="create-placement"`);
    expect(okHtml).toContain(t.placementLabel);
    expect(okHtml).toContain(`<option value="" selected="">${t.placementAuto}</option>`);
    expect(okHtml).toContain(`<optgroup label="${t.placementPoolsGroup}">`);
    expect(okHtml).toContain(`<option value="pool:p_1">Dedicated EU</option>`);
    expect(okHtml).not.toContain("Draining EU");
    expect(okHtml).toContain(`<optgroup label="${t.placementHostsGroup}">`);
    expect(okHtml).toContain(`<option value="host:h_local">local-01.example.test</option>`);
    expect(okHtml).toContain(`<option value="host:h_online">worker-01.example.test</option>`);
    expect(okHtml).toContain(
      `<option value="host:h_offline">${format(t.placementOfflineLabel, { hostname: "worker-02.example.test" })}</option>`,
    );
    expect(okHtml).toContain(`aria-describedby="create-placement-note"`);
    expect(okHtml).not.toContain('aria-invalid="');
    expect(okHtml).toContain(t.placementHint);

    const errHtml = renderHtml(
      m,
      createElement(SitePlacementSelect, {
        id: "create-placement",
        value: "host:h_offline",
        onChange: () => {},
        hosts,
        nodePools: [],
        error: m.admin.hosts.errors.node_tunnel_offline,
      }),
    );
    expect(errHtml).not.toContain(`<optgroup label="${t.placementPoolsGroup}">`);
    expect(errHtml).toContain('aria-invalid="true"');
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain(m.admin.hosts.errors.node_tunnel_offline);
  });
});

describe("AdminNewSite placement integration", () => {
  const fetchMock = vi.fn();
  const hosts = [
    makeHost({ id: "h_1", hostname: "cp-01.example.test" }),
    makeHost({ id: "h_2", hostname: "worker-02.example.test", transportMode: "remote-outbound", tunnelConnected: false }),
  ];
  const nodePools = [makePool({ id: "p_1", name: "Dedicated Milan" })];

  beforeEach(() => {
    fetchMock.mockReset();
    push.mockReset();
    refresh.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("hides placement selector and summary row on single-node installs and omits placement keys on submit", async () => {
    for (const single of [[], [hosts[0]!]]) {
      const html = renderHtml(
        en,
        createElement(AdminNewSite, { customers: CUSTOMERS, csrfToken: "csrf", siteTypes: [SITE_TYPE], hosts: single, nodePools }),
      );
      expect(html).not.toContain('id="create-placement"');
      expect(html).not.toContain(en.admin.sites.placementLabel);
    }

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: { siteId: "s1" } }), { status: 202 }));
    const mount = mountWithHooks(
      AdminNewSite,
      { customers: CUSTOMERS, csrfToken: "csrf", siteTypes: [SITE_TYPE], hosts: [hosts[0]!], nodePools },
      en,
    );
    const wizard = els(mount.tree).find((e) => e.type === SiteWizard)!;
    const summaryText = textOf(wizard.props.extraSummaryRows);
    expect(summaryText).not.toContain(en.admin.sites.placementSummaryLabel);
    const res = await (wizard.props.onSubmit as (b: SiteFormBody) => Promise<SiteWizardSubmitResult>)(FORM_BODY);
    expect(res).toEqual({ ok: true });
    const sentBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(sentBody).not.toHaveProperty("hostId");
    expect(sentBody).not.toHaveProperty("nodePoolId");
  });

  it.each(LOCALES)("renders placement selector & summary on multi-node installs and forwards hostId / nodePoolId cleanly (%s)", async (_l, m) => {
    const mount = mountWithHooks(
      AdminNewSite,
      { customers: CUSTOMERS, csrfToken: "csrf", siteTypes: [SITE_TYPE], hosts, nodePools },
      m,
    );
    const findSelect = () => {
      const wizard = els(mount.tree).find((e) => e.type === SiteWizard)!;
      return els(wizard.props.extraConfigureFields).find((e) => e.type === SitePlacementSelect)!;
    };
    const summaryOf = () => {
      const wizard = els(mount.tree).find((e) => e.type === SiteWizard)!;
      return textOf(wizard.props.extraSummaryRows);
    };

    // Automatic default
    expect(findSelect()).toBeDefined();
    expect(summaryOf()).toContain(m.admin.sites.placementSummaryLabel);
    expect(summaryOf()).toContain(m.admin.sites.placementAuto);

    // Choose a host
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: { siteId: "s1" } }), { status: 202 }));
    (findSelect().props.onChange as (v: string) => void)("host:h_2");
    mount.render();
    expect(summaryOf()).toContain("worker-02.example.test");
    const wizardHost = els(mount.tree).find((e) => e.type === SiteWizard)!;
    await (wizardHost.props.onSubmit as (b: SiteFormBody) => Promise<SiteWizardSubmitResult>)(FORM_BODY);
    const hostBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(hostBody.hostId).toBe("h_2");
    expect(hostBody).not.toHaveProperty("nodePoolId");

    // Choose a pool
    (findSelect().props.onChange as (v: string) => void)("pool:p_1");
    mount.render();
    expect(summaryOf()).toContain("Dedicated Milan");
    const wizardPool = els(mount.tree).find((e) => e.type === SiteWizard)!;
    await (wizardPool.props.onSubmit as (b: SiteFormBody) => Promise<SiteWizardSubmitResult>)(FORM_BODY);
    const poolBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(poolBody.nodePoolId).toBe("p_1");
    expect(poolBody).not.toHaveProperty("hostId");

    // Reset back to automatic: neither key sent
    (findSelect().props.onChange as (v: string) => void)("");
    mount.render();
    const wizardAuto = els(mount.tree).find((e) => e.type === SiteWizard)!;
    await (wizardAuto.props.onSubmit as (b: SiteFormBody) => Promise<SiteWizardSubmitResult>)(FORM_BODY);
    const autoBody = JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(autoBody).not.toHaveProperty("hostId");
    expect(autoBody).not.toHaveProperty("nodePoolId");
  });

  it.each(LOCALES)("resolves localized placement errors, highlights select, navigates back to configure, and clears on change (%s)", async (_l, m) => {
    const cases: Array<{
      selection: string;
      status: number;
      payload: unknown;
      expectedText: string;
      expectedField: "hostId" | "nodePoolId";
      expectRefresh: boolean;
    }> = [
      {
        selection: "host:h_2",
        status: 503,
        payload: {
          error: {
            code: "NODE_TUNNEL_OFFLINE",
            message: "Remote worker offline",
            details: [{ field: "hostId", reason: "node_tunnel_offline" }],
          },
        },
        expectedText: m.admin.hosts.errors.node_tunnel_offline,
        expectedField: "hostId",
        expectRefresh: false,
      },
      {
        selection: "host:h_2",
        status: 409,
        payload: {
          error: {
            code: "DEDICATED_HOST_OCCUPIED",
            message: "Host occupied",
            details: [{ field: "hostId", reason: "dedicated_host_occupied" }],
          },
        },
        expectedText: m.admin.hosts.errors.dedicated_host_occupied,
        expectedField: "hostId",
        expectRefresh: false,
      },
      {
        selection: "pool:p_1",
        status: 422,
        payload: {
          error: {
            code: "VALIDATION_ERROR",
            message: "Request validation failed.",
            details: [{ field: "nodePoolId", reason: "pool_no_eligible_hosts" }],
          },
        },
        expectedText: m.admin.hosts.errors.pool_no_eligible_hosts,
        expectedField: "nodePoolId",
        expectRefresh: false,
      },
      {
        selection: "host:h_2",
        status: 404,
        payload: {
          error: {
            code: "NOT_FOUND",
            message: "Not found",
            details: [{ field: "hostId", reason: "host_not_found" }],
          },
        },
        expectedText: m.admin.hosts.errors.host_not_found,
        expectedField: "hostId",
        expectRefresh: true,
      },
    ];

    for (const c of cases) {
      refresh.mockReset();
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(c.payload), { status: c.status, headers: { "Content-Type": "application/json" } }),
      );
      const mount = mountWithHooks(
        AdminNewSite,
        { customers: CUSTOMERS, csrfToken: "csrf", siteTypes: [SITE_TYPE], hosts, nodePools },
        m,
      );
      const getSelect = () => {
        const wizard = els(mount.tree).find((e) => e.type === SiteWizard)!;
        return els(wizard.props.extraConfigureFields).find((e) => e.type === SitePlacementSelect)!;
      };
      (getSelect().props.onChange as (v: string) => void)(c.selection);
      mount.render();

      const wizard = els(mount.tree).find((e) => e.type === SiteWizard)!;
      const result = await (wizard.props.onSubmit as (b: SiteFormBody) => Promise<SiteWizardSubmitResult>)(FORM_BODY);
      mount.render();

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.unknown).toBe(false);
        expect(result.error).toContain(c.expectedText);
        expect(result.fieldErrors[c.expectedField]).toBe(c.expectedText);
        expect(siteWizardErrorStep(result.fieldErrors)).toBe("configure");
      }
      expect(getSelect().props.error).toBe(c.expectedText);
      if (c.expectRefresh) expect(refresh).toHaveBeenCalledTimes(1);

      // Changing placement clears the inline error.
      (getSelect().props.onChange as (v: string) => void)("");
      mount.render();
      expect(getSelect().props.error).toBeNull();
    }
  });
});

describe("CreateSiteForCustomerDialog placement integration", () => {
  const hosts = [
    makeHost({ id: "h_1", hostname: "cp-01.example.test" }),
    makeHost({ id: "h_2", hostname: "worker-02.example.test", transportMode: "remote-outbound", tunnelConnected: false }),
  ];
  const nodePools = [makePool({ id: "p_1", name: "Dedicated Milan" })];

  beforeEach(() => {
    keyedSend.mockReset();
    refresh.mockReset();
  });

  it("hides placement selector with 0 or 1 worker host and shows it with >= 2 worker hosts", () => {
    const openDialog = (dialogHosts: HostDto[]) => {
      const mount = mountWithHooks(
        CreateSiteForCustomerDialog,
        { customers: CUSTOMERS, csrfToken: "csrf", hosts: dialogHosts, nodePools },
        en,
      );
      const dialog = els(mount.tree).find((e) => typeof e.props.onOpenChange === "function")!;
      (dialog.props.onOpenChange as (o: boolean) => void)(true);
      mount.render();
      const form = els(mount.tree).find((e) => e.type === SiteForm)!;
      return els(form.props.extraFields).find((e) => e.type === SitePlacementSelect);
    };

    expect(openDialog([])).toBeUndefined();
    expect(openDialog([hosts[0]!])).toBeUndefined();
    expect(openDialog(hosts)).toBeDefined();
  });

  it.each(LOCALES)("forwards hostId / nodePoolId, surfaces localized placement errors, and clears state on change (%s)", async (_l, m) => {
    const mount = mountWithHooks(
      CreateSiteForCustomerDialog,
      { customers: CUSTOMERS, csrfToken: "csrf", hosts, nodePools },
      m,
    );
    const dialog = els(mount.tree).find((e) => typeof e.props.onOpenChange === "function")!;
    (dialog.props.onOpenChange as (o: boolean) => void)(true);
    mount.render();

    const getForm = () => els(mount.tree).find((e) => e.type === SiteForm)!;
    const getSelect = () => els(getForm().props.extraFields).find((e) => e.type === SitePlacementSelect)!;

    // Select a remote host and receive NODE_TUNNEL_OFFLINE
    (getSelect().props.onChange as (v: string) => void)("host:h_2");
    mount.render();
    keyedSend.mockResolvedValueOnce({
      ok: false,
      code: "NODE_TUNNEL_OFFLINE",
      field: "hostId",
      reason: "node_tunnel_offline",
      fields: ["hostId"],
    });
    await (getForm().props.onSubmit as (b: SiteFormBody) => Promise<void>)(FORM_BODY);
    mount.render();

    expect(keyedSend).toHaveBeenLastCalledWith(
      expect.any(Object),
      "csrf",
      "create",
      "POST",
      "/api/admin/sites",
      expect.objectContaining({ hostId: "h_2", ownerOrganizationId: "org_acme" }),
    );
    const firstPayload = keyedSend.mock.calls[0]![5] as Record<string, unknown>;
    expect(firstPayload).not.toHaveProperty("nodePoolId");
    expect(getSelect().props.error).toBe(m.admin.hosts.errors.node_tunnel_offline);
    expect(textOf(mount.tree)).toContain(m.admin.hosts.errors.node_tunnel_offline);

    // Switch to a pool: clears error and sends nodePoolId
    (getSelect().props.onChange as (v: string) => void)("pool:p_1");
    mount.render();
    expect(getSelect().props.error).toBeNull();
    keyedSend.mockResolvedValueOnce({ ok: true, data: { siteId: "s1" } });
    await (getForm().props.onSubmit as (b: SiteFormBody) => Promise<void>)(FORM_BODY);
    mount.render();

    const secondPayload = keyedSend.mock.calls[1]![5] as Record<string, unknown>;
    expect(secondPayload.nodePoolId).toBe("p_1");
    expect(secondPayload).not.toHaveProperty("hostId");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(LOCALES)(
    "preserves multi-field placement detail reason/message, apiMessage, and refreshes on missing placement targets (%s)",
    async (_l, m) => {
      const mount = mountWithHooks(
        CreateSiteForCustomerDialog,
        { customers: CUSTOMERS, csrfToken: "csrf", hosts, nodePools },
        m,
      );
      const dialog = els(mount.tree).find((e) => typeof e.props.onOpenChange === "function")!;
      (dialog.props.onOpenChange as (o: boolean) => void)(true);
      mount.render();

      const getForm = () => els(mount.tree).find((e) => e.type === SiteForm)!;
      const getSelect = () => els(getForm().props.extraFields).find((e) => e.type === SitePlacementSelect)!;

      // Multi-field validation error where hostId is the 2nd detail entry (not details[0])
      keyedSend.mockResolvedValueOnce({
        ok: false,
        code: "VALIDATION_ERROR",
        field: "name",
        reason: "too_small",
        message: "Name too short",
        fields: ["name", "hostId"],
        details: [
          { field: "name", reason: "too_small", message: "Name too short" },
          { field: "hostId", reason: "host_not_worker", message: "Target host does not carry the worker role." },
        ],
        apiMessage: "Request validation failed.",
      });
      await (getForm().props.onSubmit as (b: SiteFormBody) => Promise<void>)(FORM_BODY);
      mount.render();

      expect(getSelect().props.error).toBe(m.admin.hosts.errors.host_not_worker);
      expect(getForm().props.fieldErrors).toHaveProperty("name");
      expect(refresh).not.toHaveBeenCalled();

      // Missing hostId and nodePoolId trigger router.refresh() to reload stale placement options
      for (const [field, reason] of [
        ["hostId", "host_not_found"],
        ["nodePoolId", "node_pool_not_found"],
      ] as const) {
        refresh.mockReset();
        keyedSend.mockResolvedValueOnce({
          ok: false,
          code: "NOT_FOUND",
          field,
          reason,
          fields: [field],
          details: [{ field, reason }],
        });
        await (getForm().props.onSubmit as (b: SiteFormBody) => Promise<void>)(FORM_BODY);
        mount.render();
        expect(getSelect().props.error).toBe(m.admin.hosts.errors[reason]);
        expect(refresh).toHaveBeenCalledTimes(1);
      }

      // Concrete top-level apiMessage is preserved when details are empty
      keyedSend.mockResolvedValueOnce({
        ok: false,
        code: "HOST_POLICY_DENIED",
        fields: [],
        details: [],
        apiMessage: "Host policy blocked placement on host-eu-02.",
      });
      await (getForm().props.onSubmit as (b: SiteFormBody) => Promise<void>)(FORM_BODY);
      mount.render();
      expect(getSelect().props.error).toBe("Host policy blocked placement on host-eu-02.");
    },
  );
});

describe("SitesTable conditional Server column", () => {
  const heads = (out: string) => [...out.matchAll(/<th[^>]*>([^]*?)<\/th>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));
  const rows = (out: string) => out.split("<tr").slice(1);
  const rowOf = (out: string, name: string) => rows(out).find((r) => r.includes(`>${name}<`)) ?? "";
  const cells = (row: string) => [...row.matchAll(/<td[^>]*>([^]*?)<\/td>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));

  it.each(LOCALES)("omits Server column when no row has hostHostname (%s)", (_l, m) => {
    const out = renderHtml(m, createElement(SitesTable, { sites: [makeSite("a")], customers: [], csrfToken: "csrf" }));
    expect(heads(out)).not.toContain(m.admin.sites.colHost);
  });

  it.each(LOCALES)("renders Server column with host link, fault domain, fallback, stack dash, and XSS escaping (%s)", (_l, m) => {
    const t = m.admin.sites;
    const evil = `<script>alert("xss")</script>`;
    const escaped = "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;";
    const sites = [
      makeSite("a", { hostId: "host/eu 1", hostHostname: "worker-eu-01.example.test", faultDomainName: "EU Milan" }),
      makeSite("b", { hostId: "host_2", hostHostname: evil, faultDomainName: evil }),
      makeSite("c", { hostHostname: "plain-no-id.example.test" }),
      makeSite("d"),
    ];
    const out = renderHtml(
      m,
      createElement(SitesTable, { sites, stacks: [makeStack("s1")], customers: [], csrfToken: "csrf" }),
    );

    expect(heads(out)).toEqual([t.colName, t.colKind, t.colDomain, t.colOwner, t.colHost, t.colPhp, t.colTemplate, t.colStatus, t.colActions]);
    expect(out.indexOf(t.colOwner)).toBeLessThan(out.indexOf(`>${t.colHost}<`));
    expect(out.indexOf(`>${t.colHost}<`)).toBeLessThan(out.indexOf(t.colPhp));
    expect(out.indexOf(t.colPhp)).toBeLessThan(out.indexOf(`>${t.colTemplate}<`));

    const rowA = rowOf(out, "wp-a");
    expect(rowA).toContain('href="/admin/hosts/host%2Feu%201"');
    expect(rowA).toContain("font-mono");
    expect(rowA).toContain("worker-eu-01.example.test");
    expect(rowA).toContain("EU Milan");

    const rowB = rowOf(out, "wp-b");
    expect(rowB).not.toContain("<script");
    expect(rowB).toContain(escaped);

    const rowC = rowOf(out, "wp-c");
    expect(rowC).toContain("plain-no-id.example.test");
    expect(rowC).not.toContain("/admin/hosts/");

    const rowD = rowOf(out, "wp-d");
    expect(cells(rowD)[4]).toBe("-");

    const rowStack = rowOf(out, "app-s1");
    expect(cells(rowStack)).toHaveLength(9);
    expect(cells(rowStack)[4]).toBe("-");
  });
});
