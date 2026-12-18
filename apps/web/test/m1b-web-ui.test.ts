import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AdminAppStackDto,
  AdminAppStacksDto,
  AdminBackupTargetDto,
  AdminSiteBackupStatusDto,
  AdminSiteDto,
  BackupPolicyDto,
  BackupSettingsDto,
  CustomerAppTemplateDto,
  HostDto,
  NodePoolDto,
} from "@hosting-panel/contracts";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { els, mountWithHooks, textOf } from "./hook-runtime";

const fetchUpstream = vi.fn();
const getServerSession = vi.fn();
const getSessionFromRequest = vi.fn();
const getRequestLocale = vi.fn();
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/lib/server-session", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
  getSessionFromRequest: (...a: unknown[]) => getSessionFromRequest(...a),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: (...a: unknown[]) => getRequestLocale(...a) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => router,
  usePathname: () => "/admin/sites",
  useSearchParams: () => new URLSearchParams(),
}));
// Render Radix Dialog inline when open so static markup and hook-runtime tests can inspect form controls.
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h, Fragment } = await import("react");
  const part = (tag: string) => ({ children }: { children?: ReactNode }) => h(tag, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h(Fragment, null, children) : null),
    DialogTrigger: ({ children }: { children?: ReactNode }) => h(Fragment, null, children),
    DialogContent: part("section"),
    DialogHeader: part("header"),
    DialogFooter: part("footer"),
    DialogTitle: part("h2"),
    DialogDescription: part("p"),
  };
});

import AdminAppStackPage from "@/app/admin/apps/[stackId]/page";
import AdminBackupsPage from "@/app/admin/backups/page";
import AdminAppWizardPage from "@/app/admin/sites/new/[templateId]/page";
import { POST as testBackupTargetRoute } from "@/app/api/admin/backup-targets/[targetId]/test/route";
import { BackupCatalog } from "@/components/admin/backup-catalog";
import { BackupSettings } from "@/components/admin/backup-settings";
import { BackupSiteStatus } from "@/components/admin/backup-site-status";
import { BackupTargets, targetErrorText } from "@/components/admin/backup-targets";
import { isSitePlacementError, SitePlacementSelect } from "@/components/admin/site-placement-select";
import { SitesTable } from "@/components/admin/sites-table";
import { appStackRefusalText } from "@/components/app-stacks/app-stack-view";
import { AppWizard } from "@/components/app-stacks/app-wizard";
import { RestoreBackupDialog, RestoreBackupForm } from "@/components/customer/restore-backup-dialog";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { RowActions, RowActionsItem } from "@/components/ui/row-actions";

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;

const NOW = "2026-12-10T10:00:00.000Z";
const TARGET_S3 = `bkt_${"a".repeat(32)}`;
const TARGET_LOCAL = `bkt_${"c".repeat(32)}`;
const TARGET_ARCHIVED = `bkt_${"d".repeat(32)}`;

const renderHtml = (m: Messages, node: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node }))
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

const makeHost = (over: Partial<HostDto> = {}): HostDto => ({
  id: "host_cp",
  name: "Control Plane",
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

const CP_HOST = makeHost({ id: "host_cp", hostname: "cp-01.example.test" });
const WORKER_ONLINE = makeHost({
  id: "host_w1",
  name: "Worker Frankfurt",
  hostname: "worker-fra-01.example.test",
  nodeRoles: ["worker"],
  transportMode: "remote-outbound",
  tunnelConnected: true,
});
const WORKER_OFFLINE = makeHost({
  id: "host_w2",
  name: "Worker Milan",
  hostname: "worker-mi-02.example.test",
  nodeRoles: ["worker"],
  transportMode: "remote-outbound",
  tunnelConnected: false,
});

const POOL_ACTIVE: NodePoolDto = {
  id: "pool_eu",
  clusterId: "cluster_1",
  name: "EU Dedicated",
  slug: "eu-dedicated",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
};

const POOL_DRAINING: NodePoolDto = {
  ...POOL_ACTIVE,
  id: "pool_drain",
  name: "Draining Pool",
  slug: "draining-pool",
  status: "draining",
};

const ENTRY_NO_SECRETS: CustomerAppTemplateDto = {
  id: "atpl_notes",
  name: "Notes",
  description: "Shared notes",
  category: "content",
  versionId: "atv_notes_2",
  versionNumber: 2,
  componentCount: 1,
  cpuMilli: 500,
  memoryBytes: String(256 * 1024 * 1024),
  volumeCount: 1,
  hasIngress: true,
  parameters: [{ key: "title", label: "Board title", type: "string", default: "My notes", customer: true }],
  ingress: [{ componentKey: "web", port: 8080 }],
  components: [{ key: "web", cpuMilli: 500, memoryBytes: String(256 * 1024 * 1024) }],
};

const CUSTOMERS = [
  {
    organizationId: "org_acme",
    name: "Acme",
    ownerEmail: "owner@acme.test",
    siteCount: 0,
    maxSites: null,
    appStackCount: 0,
    maxAppStacks: null,
    quota: null,
  },
];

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

type AdminStackRow = AdminAppStacksDto["stacks"][number];
const makeStackRow = (id: string, over: Partial<AdminStackRow> = {}): AdminStackRow => ({
  id,
  name: `app-${id}`,
  organizationName: "Beta",
  templateId: "atpl_notes",
  templateName: "Notes",
  versionNumber: 2,
  status: "running",
  primaryHostname: `${id}.apps.example.test`,
  olderSettings: false,
  ...over,
});

const makeStackDetail = (over: Partial<AdminAppStackDto> = {}): AdminAppStackDto => ({
  id: "stk_a1",
  name: "notes",
  organizationId: "org_beta",
  organizationName: "Beta",
  templateId: "atpl_notes",
  templateName: "Notes",
  versionNumber: 3,
  status: "running",
  primaryHostname: "notes.apps.example.test",
  olderSettings: false,
  components: [{ key: "web", health: "healthy", profile: "standard" }],
  volumes: [{ key: "data" }],
  ...over,
});

const makeBackupSettings = (over: Partial<BackupSettingsDto> = {}): BackupSettingsDto => ({
  available: true,
  configured: true,
  endpoint: "https://s3.example.com",
  region: "eu-south-1",
  bucket: "hosting-backups",
  prefix: "panel/prod",
  accessKeyId: "AKIAEXAMPLE123",
  secretAccessKeySet: true,
  scheduleHourUtc: 2,
  retentionDays: 14,
  lastNightlyRunOn: "2026-12-09",
  lastTest: { outcome: "ok", problem: null, at: NOW },
  updatedAt: NOW,
  lastPanelBackup: null,
  newestBackupsTotalBytes: 0,
  ...over,
});

const makeBackupTarget = (over: Partial<AdminBackupTargetDto> & { id: string; kind: "s3" | "local" }): AdminBackupTargetDto => ({
  name: over.kind === "local" ? "This server" : "Offsite S3",
  enabled: true,
  customerSelectable: false,
  legacy: false,
  archivedAt: null,
  retentionDays: null,
  s3:
    over.kind === "s3"
      ? {
          endpoint: "https://s3.example.com",
          region: "eu-south-1",
          bucket: "hosting-backups",
          prefix: "panel/prod",
          accessKeyId: "AKIAEXAMPLE123",
          secretAccessKeySet: true,
        }
      : null,
  local: over.kind === "local" ? { root: "/var/lib/hosting-panel/local-repos", initializedAt: NOW } : null,
  lastTest: null,
  usage: { policies: ["default_site"], copies: 4, applications: 0 },
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

const makeSiteBackupRow = (over: Partial<AdminSiteBackupStatusDto> = {}): AdminSiteBackupStatusDto => ({
  siteId: "site_1",
  siteName: "Hotel Bella Vista",
  organizationId: "org_acme",
  organizationName: "Acme SRL",
  lastSuccessAt: NOW,
  lastAttemptAt: NOW,
  lastStatus: "succeeded",
  problem: null,
  runningOperationId: null,
  lastSuccessBackupId: `bkp_${"1".repeat(32)}`,
  lastSuccessSizeBytes: 1024 * 1024,
  lastRestore: null,
  ...over,
});

const makePolicy = (scope: "default_site" | "panel"): BackupPolicyDto => ({
  scope,
  siteId: null,
  scheduleHourUtc: scope === "panel" ? null : 2,
  retentionDays: 14,
  targets: [{ targetId: TARGET_S3, kind: "s3", priority: 1, required: true }],
  updatedAt: NOW,
});

describe("M1-B Wave 2D: Admin App Stack Placement (/admin/sites/new/[templateId] + AppWizard)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("fetches hosts & pools on /admin/sites/new/[templateId], renders #app-placement on multi-node, and hides on single-node or 404", async () => {
    const mockPage = (hostsPayload: unknown[] | null, poolsPayload: unknown[] | null) => {
      fetchUpstream.mockImplementation(async (path: string) => {
        if (path === "v1/me") return { ok: true, status: 200, data: { data: { platformCapabilities: { applicationStacksAvailable: true } } } };
        if (path === "v1/admin/sites") return { ok: true, status: 200, data: { data: { sites: [], customers: CUSTOMERS, certificateAlerts: [] } } };
        if (path === "v1/admin/app-templates/catalog/atpl_notes") return { ok: true, status: 200, data: { data: ENTRY_NO_SECRETS } };
        if (path === "v1/hosts" && hostsPayload !== null) return { ok: true, status: 200, data: { data: hostsPayload } };
        if (path === "v1/node-pools" && poolsPayload !== null) return { ok: true, status: 200, data: { data: poolsPayload } };
        return { ok: false, status: 404, error: { code: "NOT_FOUND" } };
      });
    };

    // 404 on hosts/pools degrades gracefully without placement selector.
    mockPage(null, null);
    const fallbackOut = renderHtml(en, await AdminAppWizardPage({ params: Promise.resolve({ templateId: "atpl_notes" }) }));
    expect(fallbackOut).toContain('id="app-owner"');
    expect(fallbackOut).not.toContain('id="app-placement"');

    // Single worker hides placement selector.
    mockPage([CP_HOST], [POOL_ACTIVE]);
    const singleOut = renderHtml(en, await AdminAppWizardPage({ params: Promise.resolve({ templateId: "atpl_notes" }) }));
    expect(singleOut).not.toContain('id="app-placement"');

    // Multi-node renders active pools and schedulable workers (including offline label).
    mockPage([CP_HOST, WORKER_ONLINE, WORKER_OFFLINE], [POOL_ACTIVE, POOL_DRAINING]);
    const multiOut = renderHtml(en, await AdminAppWizardPage({ params: Promise.resolve({ templateId: "atpl_notes" }) }));
    expect(multiOut).toContain('id="app-placement"');
    expect(multiOut).toContain(`<option value="pool:pool_eu">EU Dedicated</option>`);
    expect(multiOut).not.toContain("Draining Pool");
    expect(multiOut).toContain(`<option value="host:host_cp">cp-01.example.test</option>`);
    expect(multiOut).toContain(`<option value="host:host_w1">worker-fra-01.example.test</option>`);
    expect(multiOut).toContain(
      `<option value="host:host_w2">${format(en.admin.sites.placementOfflineLabel, { hostname: "worker-mi-02.example.test" })}</option>`,
    );
  });

  it("never renders #app-placement on customer AppWizard flow even when hosts are passed", () => {
    const out = renderHtml(
      en,
      createElement(AppWizard, {
        orgId: "org_acme",
        csrfToken: "csrf",
        entry: ENTRY_NO_SECRETS,
        hosts: [CP_HOST, WORKER_ONLINE],
        nodePools: [POOL_ACTIVE],
      }),
    );
    expect(out).not.toContain('id="app-placement"');
    expect(out).not.toContain(en.admin.sites.placementLabel);
  });

  it.each(LOCALES)("forwards hostId / nodePoolId, renders review summary, and omits empty placement keys (%s)", async (_l, m) => {
    const hosts = [CP_HOST, WORKER_ONLINE, WORKER_OFFLINE];
    const nodePools = [POOL_ACTIVE];

    const runCreateWithPlacement = async (selection: string) => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ data: { stackId: "stk_new", operationId: "op_1" } }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const mount = mountWithHooks(
        AppWizard,
        {
          csrfToken: "csrf",
          entry: ENTRY_NO_SECRETS,
          apiBase: "/api/admin/app-stacks",
          backHref: "/admin/sites/new",
          appsHref: "/admin/sites",
          detailBase: "/admin/apps",
          customers: CUSTOMERS,
          hosts,
          nodePools,
        },
        m,
      );

      // Step 1: configure name + placement
      const nameInput = els(mount.tree).find((e) => e.props.id === "app-name")!;
      (nameInput.props.onChange as (e: unknown) => void)({ target: { value: "team-notes" } });
      const placementSelect = els(mount.tree).find((e) => e.type === SitePlacementSelect)!;
      expect(placementSelect.props.id).toBe("app-placement");
      (placementSelect.props.onChange as (v: string) => void)(selection);
      mount.render();

      // Configure -> Domains -> Review
      const nextBtn1 = els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!;
      (nextBtn1.props.onClick as () => void)();
      mount.render();
      const nextBtn2 = els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!;
      (nextBtn2.props.onClick as () => void)();
      mount.render();

      const reviewText = textOf(mount.tree);
      expect(reviewText).toContain(m.admin.sites.placementSummaryLabel);

      // Submit
      const installBtn = els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.install)!;
      await (installBtn.props.onClick as () => Promise<void>)();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      mount.unmount();
      return { reviewText, url, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    };

    const auto = await runCreateWithPlacement("");
    expect(auto.url).toBe("/api/admin/app-stacks");
    expect(auto.reviewText).toContain(m.admin.sites.placementAuto);
    expect(auto.body).not.toHaveProperty("hostId");
    expect(auto.body).not.toHaveProperty("nodePoolId");

    const byHost = await runCreateWithPlacement("host:host_w1");
    expect(byHost.reviewText).toContain("worker-fra-01.example.test");
    expect(byHost.body.hostId).toBe("host_w1");
    expect(byHost.body).not.toHaveProperty("nodePoolId");

    const byPool = await runCreateWithPlacement("pool:pool_eu");
    expect(byPool.reviewText).toContain("EU Dedicated");
    expect(byPool.body.nodePoolId).toBe("pool_eu");
    expect(byPool.body).not.toHaveProperty("hostId");
  });

  it.each(LOCALES)("handles localized placement errors, settles NODE_TUNNEL_OFFLINE with fresh key, returns to configure, and refreshes on missing host/pool (%s)", async (_l, m) => {
    const hosts = [CP_HOST, WORKER_ONLINE, WORKER_OFFLINE];
    const nodePools = [POOL_ACTIVE];

    const scenarios = [
      {
        selection: "host:host_w2",
        status: 503,
        payload: { error: { code: "NODE_TUNNEL_OFFLINE", message: "Offline", details: [{ field: "hostId", reason: "node_tunnel_offline" }] } },
        expectedText: m.admin.hosts.errors.node_tunnel_offline,
        expectRefresh: false,
      },
      {
        selection: "host:host_w2",
        status: 409,
        payload: { error: { code: "DEDICATED_HOST_OCCUPIED", message: "Occupied", details: [{ field: "hostId", reason: "dedicated_host_occupied" }] } },
        expectedText: m.admin.hosts.errors.dedicated_host_occupied,
        expectRefresh: false,
      },
      {
        selection: "pool:pool_eu",
        status: 422,
        payload: { error: { code: "VALIDATION_ERROR", message: "Validation failed", details: [{ field: "nodePoolId", reason: "pool_no_eligible_hosts" }] } },
        expectedText: m.admin.hosts.errors.pool_no_eligible_hosts,
        expectRefresh: false,
      },
      {
        selection: "host:host_w2",
        status: 404,
        payload: { error: { code: "NOT_FOUND", message: "Not found", details: [{ field: "hostId", reason: "host_not_found" }] } },
        expectedText: m.admin.hosts.errors.host_not_found,
        expectRefresh: true,
      },
      {
        selection: "pool:pool_eu",
        status: 404,
        payload: { error: { code: "NOT_FOUND", message: "Not found", details: [{ field: "nodePoolId", reason: "node_pool_not_found" }] } },
        expectedText: m.admin.hosts.errors.node_pool_not_found,
        expectRefresh: true,
      },
    ] as const;

    for (const s of scenarios) {
      router.push.mockReset();
      router.refresh.mockReset();
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify(s.payload), { status: s.status, headers: { "Content-Type": "application/json" } }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ data: { stackId: "stk_ok", operationId: "op_ok" } }), {
            status: 202,
            headers: { "Content-Type": "application/json" },
          }),
        );

      const mount = mountWithHooks(
        AppWizard,
        {
          csrfToken: "csrf",
          entry: ENTRY_NO_SECRETS,
          apiBase: "/api/admin/app-stacks",
          backHref: "/admin/sites/new",
          appsHref: "/admin/sites",
          detailBase: "/admin/apps",
          customers: CUSTOMERS,
          hosts,
          nodePools,
        },
        m,
      );

      (els(mount.tree).find((e) => e.props.id === "app-name")!.props.onChange as (e: unknown) => void)({ target: { value: "notes-app" } });
      (els(mount.tree).find((e) => e.type === SitePlacementSelect)!.props.onChange as (v: string) => void)(s.selection);
      mount.render();

      // Advance to review
      (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!.props.onClick as () => void)();
      mount.render();
      (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!.props.onClick as () => void)();
      mount.render();

      // First submit -> placement refusal
      await (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.install)!.props.onClick as () => Promise<void>)();
      mount.render();

      // Must return to configure step with inline placement error and NOT enter unsure state
      const selectAfter = els(mount.tree).find((e) => e.type === SitePlacementSelect)!;
      expect(selectAfter).toBeDefined();
      expect(selectAfter.props.error).toBe(s.expectedText);
      expect(textOf(mount.tree)).toContain(s.expectedText);
      expect(textOf(mount.tree)).not.toContain(m.apps.wizard.createUnknown);
      expect(router.push).not.toHaveBeenCalled();
      expect(router.refresh).toHaveBeenCalledTimes(s.expectRefresh ? 1 : 0);

      // Changing placement clears inline placement error and retrying uses a NEW idempotency key
      (selectAfter.props.onChange as (v: string) => void)("host:host_w1");
      mount.render();
      expect(els(mount.tree).find((e) => e.type === SitePlacementSelect)!.props.error).toBeNull();

      (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!.props.onClick as () => void)();
      mount.render();
      (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.next)!.props.onClick as () => void)();
      mount.render();
      await (els(mount.tree).find((e) => e.type === Button && textOf(e) === m.apps.wizard.install)!.props.onClick as () => Promise<void>)();

      const firstKey = ((fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"];
      const secondKey = ((fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"];
      expect(secondKey).not.toBe(firstKey);
      expect(router.push).toHaveBeenCalledWith("/admin/apps/stk_ok");
      mount.unmount();
    }
  });
});

describe("M1-B Wave 2D: SitesTable Server column for App Stacks & /admin/apps/[stackId] Facts", () => {
  const heads = (out: string) => [...out.matchAll(/<th[^>]*>([^]*?)<\/th>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));
  const rows = (out: string) => out.split("<tr").slice(1);
  const rowOf = (out: string, name: string) => rows(out).find((r) => r.includes(`>${name}<`)) ?? "";
  const cells = (row: string) => [...row.matchAll(/<td[^>]*>([^]*?)<\/td>/g)].map((x) => (x[1] ?? "").replace(/<[^>]+>/g, ""));

  it.each(LOCALES)("shows Server column when only stacks carry hostHostname, with link, fault domain, fallback, and XSS escaping (%s)", (_l, m) => {
    const t = m.admin.sites;
    const evil = `<script>alert("xss")</script>`;
    const escaped = "&lt;script&gt;alert(\"xss\")&lt;/script&gt;";

    const stacksOnly = renderHtml(
      m,
      createElement(SitesTable, {
        sites: [],
        stacks: [
          makeStackRow("s1", { hostId: "host/eu 1", hostHostname: "worker-eu-01.example.test", faultDomainName: "EU Milan" }),
          makeStackRow("s2", { hostId: "host_2", hostHostname: evil, faultDomainName: evil }),
          makeStackRow("s3", { hostHostname: "plain-stack-host.example.test" }),
          makeStackRow("s4"),
        ],
        customers: [],
        csrfToken: "csrf",
      }),
    );

    expect(heads(stacksOnly)).toEqual([t.colName, t.colKind, t.colDomain, t.colOwner, t.colHost, t.colTemplate, t.colStatus]);

    const r1 = rowOf(stacksOnly, "app-s1");
    expect(r1).toContain('href="/admin/hosts/host%2Feu%201"');
    expect(r1).toContain("font-mono");
    expect(r1).toContain("worker-eu-01.example.test");
    expect(r1).toContain("EU Milan");
    expect(r1).not.toContain("<button");

    const r2 = rowOf(stacksOnly, "app-s2");
    expect(r2).not.toContain("<script");
    expect(r2).toContain(escaped);

    const r3 = rowOf(stacksOnly, "app-s3");
    expect(r3).toContain("plain-stack-host.example.test");
    expect(r3).not.toContain("/admin/hosts/");

    const r4 = rowOf(stacksOnly, "app-s4");
    expect(cells(r4)[4]).toBe("-");

    // Mixed sites + stacks where only stack carries hostHostname still shows column for both.
    const mixed = renderHtml(
      m,
      createElement(SitesTable, {
        sites: [makeSite("a")],
        stacks: [makeStackRow("s1", { hostId: "host_w1", hostHostname: "worker-fra-01.example.test" })],
        customers: [],
        csrfToken: "csrf",
      }),
    );
    expect(heads(mixed)).toContain(t.colHost);
    expect(cells(rowOf(mixed, "wp-a"))[4]).toBe("-");
    expect(rowOf(mixed, "app-s1")).toContain('href="/admin/hosts/host_w1"');
  });

  it.each(LOCALES)("renders hosting server Fact on /admin/apps/[stackId] only when hostHostname is populated (%s)", async (locale, m) => {
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf", user: { isServerAdmin: true } });
    getRequestLocale.mockResolvedValue(locale);

    const serveStack = (dto: AdminAppStackDto) => {
      fetchUpstream.mockImplementation(async (path: string) => {
        if (path === "v1/admin/app-stacks/stk_a1") return { ok: true, status: 200, data: { data: dto } };
        if (path === "v1/admin/app-stacks/stk_a1/backups") return { ok: true, status: 200, data: { data: { available: true, backups: [] } } };
        if (path === "v1/admin/app-stacks/stk_a1/backup-targets") return { ok: true, status: 200, data: { data: { targetIds: null } } };
        if (path === "v1/admin/backup-targets") return { ok: true, status: 200, data: { data: { targets: [], localRootConfigured: false } } };
        return { ok: false, status: 404 };
      });
    };

    serveStack(makeStackDetail());
    const withoutHost = renderHtml(
      m,
      await AdminAppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }), searchParams: Promise.resolve({}) }),
    );
    expect(withoutHost).not.toContain(`>${m.admin.sites.colHost}</dt>`);

    serveStack(
      makeStackDetail({
        hostId: "host/eu 1",
        hostHostname: "worker-fra-01.example.test",
        faultDomainName: "EU Frankfurt",
      }),
    );
    const withHost = renderHtml(
      m,
      await AdminAppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }), searchParams: Promise.resolve({}) }),
    );
    expect(withHost).toContain(`>${m.admin.sites.colHost}</dt>`);
    expect(withHost).toContain('href="/admin/hosts/host%2Feu%201"');
    expect(withHost).toContain("font-mono");
    expect(withHost).toContain("worker-fra-01.example.test");
    expect(withHost).toContain("EU Frankfurt");

    // Without hostId, renders plain monospace text without a broken link.
    serveStack(makeStackDetail({ hostHostname: "plain-node.example.test", faultDomainName: null }));
    const plainHost = renderHtml(
      m,
      await AdminAppStackPage({ params: Promise.resolve({ stackId: "stk_a1" }), searchParams: Promise.resolve({}) }),
    );
    expect(plainHost).toContain(`>${m.admin.sites.colHost}</dt>`);
    expect(plainHost).toContain("plain-node.example.test");
    expect(plainHost).not.toContain("/admin/hosts/");
  });
});

describe("M1-B Wave 2D: POST /api/admin/backup-targets/[targetId]/test BFF validation", () => {
  const mkReq = (body: unknown, raw?: string) =>
    new Request(`http://localhost:3000/api/admin/backup-targets/${TARGET_S3}/test`, {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        Origin: "http://localhost:3000",
        "X-CSRF-Token": "csrf",
        "Idempotency-Key": "idem-test-1",
        "Content-Type": "application/json",
      },
      body: raw ?? JSON.stringify(body),
    });

  beforeEach(() => {
    fetchUpstream.mockReset();
    getSessionFromRequest.mockReset().mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
  });

  it("accepts {} and { hostId } and forwards them upstream with 45s timeout", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { outcome: "ok", problem: null } } });

    const rEmpty = await testBackupTargetRoute(mkReq({}), { params: Promise.resolve({ targetId: TARGET_S3 }) });
    expect(rEmpty.status).toBe(200);
    expect(fetchUpstream).toHaveBeenNthCalledWith(
      1,
      `v1/admin/backup-targets/${TARGET_S3}/test`,
      expect.objectContaining({ method: "POST", timeoutMs: 45_000, idempotencyKey: "idem-test-1", body: {} }),
    );

    const rHost = await testBackupTargetRoute(mkReq({ hostId: "host_w1" }), { params: Promise.resolve({ targetId: TARGET_S3 }) });
    expect(rHost.status).toBe(200);
    expect(fetchUpstream).toHaveBeenNthCalledWith(
      2,
      `v1/admin/backup-targets/${TARGET_S3}/test`,
      expect.objectContaining({ method: "POST", timeoutMs: 45_000, idempotencyKey: "idem-test-1", body: { hostId: "host_w1" } }),
    );
  });

  it("rejects unknown fields, invalid hostId, null, and arrays before reaching upstream", async () => {
    for (const bad of [{ hostId: "host_w1", extra: true }, { hostId: "" }, { hostId: 123 }, { force: true }, null, []]) {
      const res = await testBackupTargetRoute(mkReq(bad), { params: Promise.resolve({ targetId: TARGET_S3 }) });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.text()).toContain("VALIDATION_ERROR");
    }
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe("M1-B Wave 2D: Admin Cross-Host S3 Restore (RestoreBackupDialog + BackupSettings)", () => {
  const fetchMock = vi.fn();
  const S3_TARGET = makeBackupTarget({ id: TARGET_S3, kind: "s3" });
  const LOCAL_TARGET = makeBackupTarget({ id: TARGET_LOCAL, kind: "local" });
  const ARCHIVED_S3_EMPTY = makeBackupTarget({
    id: TARGET_ARCHIVED,
    kind: "s3",
    archivedAt: NOW,
    usage: { policies: [], copies: 0, applications: 0 },
  });
  const ARCHIVED_S3_WITH_COPIES = makeBackupTarget({
    id: TARGET_ARCHIVED,
    kind: "s3",
    archivedAt: NOW,
    usage: { policies: [], copies: 2, applications: 0 },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("RestoreBackupForm renders optional extraFields cleanly above the site-name confirmation input and passes busy state to render-function extraFields", async () => {
    const out = renderHtml(
      en,
      createElement(RestoreBackupForm, {
        backup: { id: "site_1", startedAt: NOW },
        siteName: "Hotel Bella Vista",
        onConfirm: async () => null,
        onCancel: () => {},
        extraFields: createElement("div", { id: "custom-extra-field" }, "Extra selector"),
      }),
    );
    expect(out).toContain('id="custom-extra-field"');
    expect(out.indexOf('id="custom-extra-field"')).toBeLessThan(out.indexOf('id="restore-site-name"'));

    // Render-function extraFields receives busy=false initially, busy=true while restore is in flight, and busy=false on error.
    let resolveConfirm: ((msg: string | null) => void) | null = null;
    const mount = mountWithHooks(
      RestoreBackupForm,
      {
        backup: { id: "site_1", startedAt: NOW },
        siteName: "Hotel Bella Vista",
        onConfirm: () =>
          new Promise<string | null>((resolve) => {
            resolveConfirm = resolve;
          }),
        onCancel: () => {},
        extraFields: (busy: boolean) =>
          createElement(NativeSelect, { id: "restore-target-host", value: "", disabled: busy, onChange: () => {} }),
      },
      en,
    );

    const hostSelectIdle = els(mount.tree).find((e) => e.type === NativeSelect && e.props.id === "restore-target-host")!;
    expect(hostSelectIdle.props.disabled).toBe(false);

    const nameInput = els(mount.tree).find((e) => e.props.id === "restore-site-name")!;
    (nameInput.props.onChange as (e: unknown) => void)({ target: { value: "Hotel Bella Vista" } });
    mount.render();

    const confirmBtn = els(mount.tree).find((e) => e.type === Button && textOf(e) === en.site.backups.restore.confirm)!;
    const pendingConfirm = (confirmBtn.props.onClick as () => Promise<void>)();
    mount.render();

    const hostSelectBusy = els(mount.tree).find((e) => e.type === NativeSelect && e.props.id === "restore-target-host")!;
    expect(hostSelectBusy.props.disabled).toBe(true);

    resolveConfirm!("Restore failed");
    await pendingConfirm;
    mount.render();

    const hostSelectAfterError = els(mount.tree).find((e) => e.type === NativeSelect && e.props.id === "restore-target-host")!;
    expect(hostSelectAfterError.props.disabled).toBe(false);
    mount.unmount();
  });

  it("hides cross-host restore selector on single-node, local-only targets, or archived S3 with 0 copies", () => {
    const cases: Array<{ label: string; hosts: HostDto[]; targets: AdminBackupTargetDto[] }> = [
      { label: "single-node", hosts: [CP_HOST], targets: [S3_TARGET] },
      { label: "local-only targets", hosts: [CP_HOST, WORKER_ONLINE], targets: [LOCAL_TARGET] },
      { label: "archived S3 without copies", hosts: [CP_HOST, WORKER_ONLINE], targets: [ARCHIVED_S3_EMPTY] },
    ];

    for (const c of cases) {
      const mount = mountWithHooks(
        BackupSettings,
        {
          csrfToken: "csrf",
          initial: makeBackupSettings(),
          sites: [makeSiteBackupRow()],
          targets: c.targets,
          hosts: c.hosts,
        },
        en,
      );
      const status = els(mount.tree).find((e) => e.type === BackupSiteStatus)!;
      (status.props.onRestore as (row: AdminSiteBackupStatusDto) => void)(makeSiteBackupRow());
      mount.render();
      const dialog = els(mount.tree).find((e) => e.type === RestoreBackupDialog)!;
      expect(dialog.props.extraFields, c.label).toBeUndefined();
      mount.unmount();
    }
  });

  it.each(LOCALES)("shows cross-host restore selector on multi-node with S3 copy, forwards targetHostId, resets on close, and resolves cross-host errors (%s)", async (_l, m) => {
    const hosts = [CP_HOST, WORKER_ONLINE, WORKER_OFFLINE];
    const row = makeSiteBackupRow();

    const mount = mountWithHooks(
      BackupSettings,
      {
        csrfToken: "csrf",
        initial: makeBackupSettings(),
        sites: [row],
        targets: [ARCHIVED_S3_WITH_COPIES],
        hosts,
      },
      m,
    );

    const openRestore = () => {
      const status = els(mount.tree).find((e) => e.type === BackupSiteStatus)!;
      (status.props.onRestore as (r: AdminSiteBackupStatusDto) => void)(row);
      mount.render();
    };
    const getDialog = () => els(mount.tree).find((e) => e.type === RestoreBackupDialog)!;
    const renderExtra = (busy = false) => {
      const extra = getDialog().props.extraFields as ((b: boolean) => ReactNode) | undefined;
      expect(typeof extra).toBe("function");
      return extra!(busy);
    };

    openRestore();
    const initialExtra = renderExtra(false);
    const initialExtraHtml = renderHtml(m, initialExtra);
    expect(initialExtraHtml).toContain('id="restore-target-host"');
    expect(initialExtraHtml).toContain(m.admin.backups.multiNode.restoreTargetHostLabel);
    expect(initialExtraHtml).toContain(m.admin.backups.multiNode.restoreTargetHostCurrent);
    expect(initialExtraHtml).toContain(m.admin.backups.multiNode.restoreTargetHostHint);
    expect(initialExtraHtml).toContain(`<option value="host_w1">worker-fra-01.example.test</option>`);
    expect(initialExtraHtml).toContain(
      `<option value="host_w2">${format(m.admin.sites.placementOfflineLabel, { hostname: "worker-mi-02.example.test" })}</option>`,
    );

    // #restore-target-host is enabled when idle (busy=false) and disabled while restore is in flight (busy=true).
    const idleSelect = els(initialExtra).find((e) => e.type === NativeSelect && e.props.id === "restore-target-host")!;
    expect(idleSelect.props.disabled).toBe(false);
    const busySelect = els(renderExtra(true)).find((e) => e.type === NativeSelect && e.props.id === "restore-target-host")!;
    expect(busySelect.props.disabled).toBe(true);

    // Selecting a destination server switches hint text to S3 cross-host hint and forwards targetHostId.
    (idleSelect.props.onChange as (e: unknown) => void)({ target: { value: "host_w1" } });
    mount.render();
    expect(renderHtml(m, renderExtra(false))).toContain(m.admin.backups.multiNode.restoreTargetHostS3Hint);

    // 1. cross_host_requires_s3 refusal
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "VALIDATION_ERROR",
            message: "Validation failed",
            details: [{ field: "targetHostId", reason: "cross_host_requires_s3" }],
          },
        }),
        { status: 422, headers: { "Content-Type": "application/json" } },
      ),
    );
    const s3Err = await (getDialog().props.onConfirm as (name: string) => Promise<string | null>)(row.siteName);
    expect(s3Err).toBe(m.admin.hosts.errors.cross_host_requires_s3);
    const firstBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(firstBody).toEqual({
      backupId: row.lastSuccessBackupId,
      confirmName: row.siteName,
      targetHostId: "host_w1",
    });

    // 2. NODE_TUNNEL_OFFLINE refusal (503) settles key & returns localized message
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "NODE_TUNNEL_OFFLINE",
            message: "Remote worker offline",
            details: [{ field: "targetHostId", reason: "node_tunnel_offline" }],
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      ),
    );
    const offlineErr = await (getDialog().props.onConfirm as (name: string) => Promise<string | null>)(row.siteName);
    expect(offlineErr).toContain(m.admin.hosts.errors.node_tunnel_offline);

    // 3. host_not_found refusal (404) refreshes router & returns localized message (and gets a fresh Idempotency-Key after NODE_TUNNEL_OFFLINE)
    router.refresh.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "NOT_FOUND",
            message: "Not found",
            details: [{ field: "targetHostId", reason: "host_not_found" }],
          },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      ),
    );
    const missingErr = await (getDialog().props.onConfirm as (name: string) => Promise<string | null>)(row.siteName);
    expect(missingErr).toContain(m.admin.hosts.errors.host_not_found);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    const offlineKey = ((fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"];
    const afterOfflineKey = ((fetchMock.mock.calls[2]![1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"];
    expect(afterOfflineKey).not.toBe(offlineKey);

    // 4. Closing dialog resets restoreTargetHostId to ""; reopening & confirming omits targetHostId
    (getDialog().props.onOpenChange as (open: boolean) => void)(false);
    mount.render();
    openRestore();
    const reopenedSelect = els(renderExtra(false)).find((e) => e.type === NativeSelect)!;
    expect(reopenedSelect.props.value).toBe("");

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { operationId: "op_r1" } }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [row] }), { status: 200 }));
    const okRes = await (getDialog().props.onConfirm as (name: string) => Promise<string | null>)(row.siteName);
    expect(okRes).toBeNull();
    const inPlaceBody = JSON.parse(String((fetchMock.mock.calls[3]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(inPlaceBody).toEqual({ backupId: row.lastSuccessBackupId, confirmName: row.siteName });
    expect(inPlaceBody).not.toHaveProperty("targetHostId");
    mount.unmount();
  });
});

describe("M1-B Wave 2D: Remote S3 Backup Target Test (BackupTargets + AdminBackupsPage)", () => {
  const fetchMock = vi.fn();
  const S3_TARGET = makeBackupTarget({ id: TARGET_S3, kind: "s3", name: "Offsite S3" });
  const LOCAL_TARGET = makeBackupTarget({ id: TARGET_LOCAL, kind: "local", name: "Local disk" });
  const ARCHIVED_S3 = makeBackupTarget({ id: TARGET_ARCHIVED, kind: "s3", name: "Archived S3", archivedAt: NOW });

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    getServerSession.mockResolvedValue({ accessToken: "tok", csrfToken: "csrf" });
    getRequestLocale.mockResolvedValue("en");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("hides test-from-server selector on single-node or when no live S3 target exists, but shows it for dedicated CP + 1 remote worker", () => {
    const single = renderHtml(
      en,
      createElement(BackupTargets, {
        csrfToken: "csrf",
        initial: { targets: [S3_TARGET, LOCAL_TARGET], localRootConfigured: true },
        localAvailable: true,
        hosts: [CP_HOST],
      }),
    );
    expect(single).not.toContain('id="backup-target-test-host"');

    const localOnly = renderHtml(
      en,
      createElement(BackupTargets, {
        csrfToken: "csrf",
        initial: { targets: [LOCAL_TARGET, ARCHIVED_S3], localRootConfigured: true },
        localAvailable: true,
        hosts: [CP_HOST, WORKER_ONLINE],
      }),
    );
    expect(localOnly).not.toContain('id="backup-target-test-host"');

    // Dedicated Control Plane (non-worker) + 1 remote worker still shows the S3 remote probe selector.
    const dedicatedCp = makeHost({
      id: "host_cp_only",
      hostname: "cp-only.example.test",
      nodeRoles: ["control-plane"],
      transportMode: "local-uds",
    });
    const dedicatedCpPlusOneWorker = renderHtml(
      en,
      createElement(BackupTargets, {
        csrfToken: "csrf",
        initial: { targets: [S3_TARGET, LOCAL_TARGET], localRootConfigured: true },
        localAvailable: true,
        hosts: [dedicatedCp, WORKER_ONLINE],
      }),
    );
    expect(dedicatedCpPlusOneWorker).toContain('id="backup-target-test-host"');
    expect(dedicatedCpPlusOneWorker).toContain(`<option value="host_w1">worker-fra-01.example.test</option>`);
    expect(dedicatedCpPlusOneWorker).not.toContain('value="host_cp_only"');
  });

  it.each(LOCALES)("renders remote S3 test host NativeSelect, reports inline remote probe outcomes without overwriting lastTest, and resolves refusals (%s)", async (_l, m) => {
    const hosts = [CP_HOST, WORKER_ONLINE, WORKER_OFFLINE];
    const mount = mountWithHooks(
      BackupTargets,
      {
        csrfToken: "csrf",
        initial: { targets: [S3_TARGET, LOCAL_TARGET, ARCHIVED_S3], localRootConfigured: true },
        localAvailable: true,
        hosts,
      },
      m,
    );

    const out = renderHtml(
      m,
      createElement(BackupTargets, {
        csrfToken: "csrf",
        initial: { targets: [S3_TARGET, LOCAL_TARGET, ARCHIVED_S3], localRootConfigured: true },
        localAvailable: true,
        hosts,
      }),
    );
    expect(out).toContain('id="backup-target-test-host"');
    expect(out).toContain(m.admin.backups.multiNode.testHostLabel);
    expect(out).toContain(`<option value="" selected="">${m.admin.backups.multiNode.testHostLocal}</option>`);
    expect(out).toContain(`<option value="host_w1">worker-fra-01.example.test</option>`);
    expect(out).toContain(
      `<option value="host_w2">${format(m.admin.sites.placementOfflineLabel, { hostname: "worker-mi-02.example.test" })}</option>`,
    );
    // Control plane local host is represented by the default "" option, not duplicated as a remote worker option.
    expect(out).not.toContain('value="host_cp"');

    // Only live S3 row menu gets the Test item; Local and Archived S3 do NOT.
    const menus = els(mount.tree).filter((e) => e.type === RowActions);
    const itemsOf = (menu: ReactElement<Record<string, unknown>>) =>
      els(menu.props.children)
        .filter((e) => e.type === RowActionsItem)
        .map((e) => textOf(e));
    const s3Menu = menus.find((menu) => menu.props.label === format(m.admin.backups.actionsFor, { name: "Offsite S3" }))!;
    const localMenu = menus.find((menu) => menu.props.label === format(m.admin.backups.actionsFor, { name: "Local disk" }))!;
    expect(itemsOf(s3Menu)).toContain(m.admin.backups.targets.test.button);
    expect(itemsOf(localMenu)).not.toContain(m.admin.backups.targets.test.button);

    const triggerS3Test = () => {
      const menu = els(mount.tree)
        .filter((e) => e.type === RowActions)
        .find((entry) => entry.props.label === format(m.admin.backups.actionsFor, { name: "Offsite S3" }))!;
      const testItem = els(menu.props.children).find(
        (e) => e.type === RowActionsItem && textOf(e) === m.admin.backups.targets.test.button,
      )!;
      (testItem.props.onSelect as () => void)();
    };

    // 1. Test S3 with default "" (control plane local) -> sends {} and reloads persisted lastTest
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { outcome: "ok", problem: null } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { targets: [S3_TARGET, LOCAL_TARGET, ARCHIVED_S3], localRootConfigured: true } }), { status: 200 }));
    triggerS3Test();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/admin/backup-targets/${TARGET_S3}/test`);
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({});

    // 2. Select remote worker "host_w1" and test S3 (outcome="ok") -> sends { hostId: "host_w1" }, displays inline success notice, and skips reload
    mount.render();
    const hostSelect = els(mount.tree).find((e) => e.type === NativeSelect && e.props.id === "backup-target-test-host")!;
    (hostSelect.props.onChange as (e: unknown) => void)({ target: { value: "host_w1" } });
    mount.render();

    fetchMock.mockReset();
    router.refresh.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { outcome: "ok", problem: null } }), { status: 200 }));
    triggerS3Test();
    const expectedOkNotice = format(m.admin.backups.multiNode.testRemoteOk, { hostname: "worker-fra-01.example.test" });
    await vi.waitFor(() => {
      mount.render();
      expect(textOf(mount.tree)).toContain(expectedOkNotice);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();
    expect(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))).toEqual({ hostId: "host_w1" });
    const okAlert = els(mount.tree).find((e) => e.type === Alert && textOf(e).includes(expectedOkNotice))!;
    expect(okAlert.props.variant).toBe("default");
    expect(okAlert.props.role).toBe("status");

    // 3. Remote probe with outcome="failed" & mapped problem -> displays inline destructive notice with localized reason
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { outcome: "failed", problem: "auth_failed" } }), { status: 200 }),
    );
    triggerS3Test();
    const expectedFailNotice = format(m.admin.backups.multiNode.testRemoteFailed, {
      hostname: "worker-fra-01.example.test",
      reason: m.admin.backups.problem.auth_failed,
    });
    await vi.waitFor(() => {
      mount.render();
      expect(textOf(mount.tree)).toContain(expectedFailNotice);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const failAlert = els(mount.tree).find((e) => e.type === Alert && textOf(e).includes(expectedFailNotice))!;
    expect(failAlert.props.variant).toBe("destructive");
    expect(failAlert.props.role).toBe("alert");

    // 4. Remote probe with outcome="failed" & null problem -> falls back to m.admin.backups.problem.other
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { outcome: "failed", problem: null } }), { status: 200 }),
    );
    triggerS3Test();
    const expectedFallbackNotice = format(m.admin.backups.multiNode.testRemoteFailed, {
      hostname: "worker-fra-01.example.test",
      reason: m.admin.backups.problem.other,
    });
    await vi.waitFor(() => {
      mount.render();
      expect(textOf(mount.tree)).toContain(expectedFallbackNotice);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5. NODE_TUNNEL_OFFLINE refusal shows localized notice and settles key
    mount.render();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "NODE_TUNNEL_OFFLINE",
            message: "Remote offline",
            details: [{ field: "hostId", reason: "node_tunnel_offline" }],
          },
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      ),
    );
    triggerS3Test();
    await vi.waitFor(() => {
      mount.render();
      expect(textOf(mount.tree)).toContain(m.admin.hosts.errors.node_tunnel_offline);
    });

    // 6. targetErrorText resolves local_target_host_mismatch, NODE_TUNNEL_OFFLINE, and host_revoked directly
    expect(targetErrorText(m, "VALIDATION_ERROR", "local_target_host_mismatch")).toBe(
      m.admin.hosts.errors.local_target_host_mismatch,
    );
    expect(targetErrorText(m, "NODE_TUNNEL_OFFLINE", "node_tunnel_offline")).toBe(
      m.admin.hosts.errors.node_tunnel_offline,
    );
    expect(targetErrorText(m, "HOST_POLICY_DENIED", "host_revoked")).toBe(
      m.admin.hosts.errors.host_revoked,
    );
    expect(isSitePlacementError("VALIDATION_ERROR", [{ reason: "host_revoked" }])).toBe(true);
    mount.unmount();
  });

  it.each(LOCALES)("appStackRefusalText localizes cross_host_link_not_supported in customer-safe wording (%s)", (_l, m) => {
    expect(appStackRefusalText(m, "VALIDATION_ERROR", "cross_host_link_not_supported")).toBe(
      m.apps.reasons.cross_host_link_not_supported,
    );
    expect(appStackRefusalText(m, "NOT_SUPPORTED", "cross_host_link_not_supported")).toBe(
      m.apps.reasons.cross_host_link_not_supported,
    );
    expect(en.apps.reasons.cross_host_link_not_supported).not.toBe(itMsgs.apps.reasons.cross_host_link_not_supported);
  });

  it("AdminBackupsPage fetches v1/hosts and passes hosts through BackupCatalog to BackupSettings & BackupTargets", async () => {
    const hosts = [CP_HOST, WORKER_ONLINE];
    const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
    fetchUpstream.mockImplementation(async (path: string) => {
      if (path === "v1/admin/backups") return ok(makeBackupSettings());
      if (path === "v1/admin/backups/sites") return ok([makeSiteBackupRow()]);
      if (path === "v1/admin/backup-targets") return ok({ targets: [S3_TARGET], localRootConfigured: false });
      if (path === "v1/admin/backup-policies/default") return ok(makePolicy("default_site"));
      if (path === "v1/admin/backup-policies/panel") return ok(makePolicy("panel"));
      if (path === "v1/me") return ok({ platformCapabilities: { localBackupTargetsAvailable: false } });
      if (path === "v1/hosts") return ok(hosts);
      return { ok: false, status: 404 };
    });

    const pageEl = (await AdminBackupsPage({ searchParams: Promise.resolve({ tab: "destinations" }) })) as ReactElement;
    const catalog = els(pageEl).find((e) => e.type === BackupCatalog)!;
    expect(catalog.props.hosts).toEqual(hosts);
  });
});
