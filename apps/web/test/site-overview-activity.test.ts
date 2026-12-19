import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationDto, SiteDetailDto } from "@hosting-panel/contracts";

// Issue #337: the site overview reads its own operations. The organization's newest operations are mostly nightly backups,
// so the page asks the API for this site's ids and the kinds it shows instead of filtering the newest 50 itself. The mock
// of the reader answers as the route does: its filters, newest first, 50 at most when no limit is given.

const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSite: vi.fn() }));
const mockApi = vi.hoisted(() => ({
  serverGet: vi.fn(),
  fetchServerSiteDomains: vi.fn(),
  fetchServerOrgOperations: vi.fn(),
  fetchServerAdminSite: vi.fn(),
  fetchServerAdminSiteAvailability: vi.fn(),
  fetchServerAdminSites: vi.fn(),
}));

vi.mock("@/lib/server-session", () => ({ getServerSession: vi.fn() }));
vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("@/lib/server-api", () => mockApi);
vi.mock("@/i18n/server", () => ({ getRequestLocale: vi.fn(async () => "en") }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/sites/site_o1",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import { en } from "@/i18n/en";
import { format } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import SiteOverviewPage from "@/app/(customer)/sites/[siteId]/page";

const render = (element: ReactElement) => renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: element }));

const SITE = {
  id: "site_o1",
  organizationId: "org_o1",
  hostAllocationId: "alloc_o1",
  name: "Overview Site",
  slug: "overview-site",
  status: "degraded",
  phpVersion: "8.4",
  siteType: "wordpress",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  services: [{ id: "svc_o1" }],
  domains: [{ id: "dom_o1", hostname: "overview.example.test", isPrimary: true, status: "active" }],
  driftSummary: { totalServices: 1, inSyncCount: 1, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" },
} as unknown as SiteDetailDto;
const params = Promise.resolve({ siteId: "site_o1" });

interface Filter {
  resourceIds?: readonly string[];
  kinds?: readonly string[];
  limit?: number;
}

const op = (id: string, kind: string, status: string, at: string, resourceId = "site_o1") =>
  ({
    id,
    organizationId: "org_o1",
    kind,
    status,
    resourceType: "site",
    resourceId,
    requestedByUserId: null,
    errorCode: null,
    errorMessage: null,
    submittedAt: at,
    startedAt: null,
    completedAt: null,
    updatedAt: at,
    steps: [],
  }) as unknown as OperationDto;

/** The route's answer: the readable rows narrowed by the filters, newest first, `limit` of them (50 by default). */
function answerAs(all: OperationDto[]) {
  mockApi.fetchServerOrgOperations.mockImplementation(async (_orgId: string, filter: Filter = {}) =>
    all
      .filter((o) => !filter.resourceIds?.length || filter.resourceIds.includes(o.resourceId))
      .filter((o) => !filter.kinds?.length || filter.kinds.includes(o.kind))
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || b.id.localeCompare(a.id))
      .slice(0, filter.limit ?? 50),
  );
}

const nightlyBackups = (count: number) =>
  Array.from({ length: count }, (_, i) => op(`op_bk_${String(i).padStart(2, "0")}`, "site.backups.create", "succeeded", `2026-11-20T0${i % 10}:00:00.000Z`));

async function overview() {
  return render((await SiteOverviewPage({ params })) as ReactElement);
}

describe("the site overview reads its own operations (issue #337)", () => {
  beforeEach(() => {
    mockData.getCustomerContext.mockResolvedValue({
      orgId: "org_o1",
      session: { csrfToken: "csrf-o1" },
      loadError: false,
      capabilities: { wordpressToolsAvailable: true },
    });
    mockData.getSite.mockResolvedValue({ ok: true, data: SITE });
    mockApi.fetchServerSiteDomains.mockResolvedValue(null);
    mockApi.fetchServerAdminSite.mockResolvedValue(null);
    mockApi.fetchServerAdminSiteAvailability.mockResolvedValue({ ok: false, outcome: "notFound" });
    mockApi.fetchServerAdminSites.mockResolvedValue(null);
    mockApi.serverGet.mockResolvedValue({ ok: false });
  });
  afterEach(() => vi.clearAllMocks());

  it("a failed setup keeps its progress card and its retry button behind 60 newer backups", async () => {
    answerAs([op("op_prov", "site.provision", "failed", "2026-11-01T10:00:00.000Z"), ...nightlyBackups(60)]);
    const html = await overview();
    expect(html).toContain(en.site.progress.title);
    expect(html).toContain(en.site.progress.failed);
    expect(html).toContain(en.site.progress.retry);
  });

  it("a setup an administrator closed by hand shows the card that asks to look at the site, with its retry button (issue #201)", async () => {
    answerAs([{ ...op("op_prov", "site.provision", "failed", "2026-11-01T10:00:00.000Z"), errorCode: "OPERATION_AMBIGUOUS" } as OperationDto]);
    const html = await overview();
    expect(html).toContain(en.site.progress.unconfirmed);
    expect(html).not.toContain(en.site.progress.failed);
    expect(html).toContain(en.site.progress.retry);
  });

  it("the recent activity lists the site's own operations behind 60 newer backups, not 'nothing has happened'", async () => {
    answerAs([
      op("op_prov", "site.provision", "succeeded", "2026-11-01T10:00:00.000Z"),
      op("op_dep", "site.deploy", "succeeded", "2026-11-02T10:00:00.000Z"),
      op("op_svc", "service.restart", "failed", "2026-11-03T10:00:00.000Z", "svc_o1"),
      ...nightlyBackups(60),
    ]);
    const html = await overview();
    expect(html).not.toContain(en.site.overview.noActivity);
    expect(html).toContain(format(en.site.activity.done, { action: en.site.activity.provision }));
    expect(html).toContain(format(en.site.activity.done, { action: en.site.activity.deploy }));
    expect(html).toContain(format(en.site.activity.failed, { action: en.site.activity.restart }));
  });

  it("asks for the ids of the site, its services and its domains with the kinds it shows, 5 at most", async () => {
    answerAs([]);
    await overview();
    const [orgId, filter] = mockApi.fetchServerOrgOperations.mock.calls[0] as [string, Filter];
    expect(orgId).toBe("org_o1");
    expect([...(filter.resourceIds ?? [])].sort()).toEqual(["dom_o1", "site_o1", "svc_o1"]);
    expect([...(filter.kinds ?? [])].sort()).toEqual(
      ["service.deploy", "service.restart", "service.stop", "site.deploy", "site.domains", "site.provision", "site.wordpress.import", "site.wordpress.update"],
    );
    expect(filter.limit).toBe(5);
  });

  it("reads the setup on its own: the site's newest site.provision alone", async () => {
    answerAs([]);
    await overview();
    const calls = mockApi.fetchServerOrgOperations.mock.calls as [string, Filter][];
    expect(calls.map(([, f]) => f)).toContainEqual({ resourceIds: ["site_o1"], kinds: ["site.provision"], limit: 1 });
  });

  it("an answer that applied no filter (an older API) still lists the site's operations and nothing else", async () => {
    mockApi.fetchServerOrgOperations.mockResolvedValue([
      op("op_bk", "site.backups.create", "succeeded", "2026-11-20T10:00:00.000Z"),
      op("op_other", "site.deploy", "succeeded", "2026-11-19T10:00:00.000Z", "site_other"),
      op("op_dep", "site.deploy", "succeeded", "2026-11-02T10:00:00.000Z"),
    ]);
    const html = await overview();
    expect([...html.matchAll(/<time /g)]).toHaveLength(1);
    expect(html).toContain(format(en.site.activity.done, { action: en.site.activity.deploy }));
  });

  it("an operations list that cannot be read says so, not 'nothing has happened'", async () => {
    mockApi.fetchServerOrgOperations.mockResolvedValue(null);
    const html = await overview();
    expect(html.replaceAll("&#x27;", "'")).toContain(en.site.overview.activityLoadError);
    expect(html).not.toContain(en.site.overview.noActivity);
  });

  it("never exposes hosting server metadata to customers", async () => {
    answerAs([]);
    mockData.getCustomerContext.mockResolvedValue({
      orgId: "org_o1",
      session: { csrfToken: "csrf-o1" },
      loadError: false,
      capabilities: { wordpressToolsAvailable: true },
      support: null,
    });
    mockApi.fetchServerAdminSite.mockResolvedValue({
      id: "site_o1",
      hostId: "host_2",
      hostHostname: "worker-eu-01.example.test",
      faultDomainName: "EU Milan",
    });
    const html = await overview();
    expect(mockApi.fetchServerAdminSite).not.toHaveBeenCalled();
    expect(mockApi.fetchServerAdminSites).not.toHaveBeenCalled();
    expect(html).not.toContain("worker-eu-01.example.test");
    expect(html).not.toContain("/admin/hosts/");
  });

  it("fetches single admin site and renders hosting server fact inside the Status panel without duplicate Server heading (with and without phpVersion)", async () => {
    answerAs([]);
    mockData.getCustomerContext.mockResolvedValue({
      orgId: "org_o1",
      session: { csrfToken: "csrf-o1" },
      loadError: false,
      capabilities: { wordpressToolsAvailable: true },
      support: { organizationId: "org_o1", organizationName: "Acme", expiresAt: "2026-12-01T12:00:00.000Z" },
    });
    mockApi.fetchServerAdminSite.mockResolvedValue({
      id: "site_o1",
      hostId: "host_2",
      hostHostname: "worker-eu-01.example.test",
      faultDomainName: "EU Milan",
    });

    const wpHtml = await overview();
    expect(mockApi.fetchServerAdminSite).toHaveBeenCalledTimes(1);
    expect(mockApi.fetchServerAdminSite).toHaveBeenCalledWith("site_o1");
    expect(mockApi.fetchServerAdminSites).not.toHaveBeenCalled();
    expect(wpHtml).toContain(en.site.overview.serverLabel);
    expect(wpHtml).toContain('href="/admin/hosts/host_2"');
    expect(wpHtml).toContain("worker-eu-01.example.test");
    expect(wpHtml).toContain("EU Milan");
    // Hosting server fact sits inside the Status panel rather than a duplicate "Server" panel heading.
    expect(wpHtml).not.toContain(`<h2 class="text-section font-semibold text-foreground">${en.site.overview.serverLabel}</h2>`);
    expect(wpHtml.indexOf(en.site.overview.statusTitle)).toBeLessThan(wpHtml.indexOf("worker-eu-01.example.test"));
    expect(wpHtml.indexOf("worker-eu-01.example.test")).toBeLessThan(wpHtml.indexOf(en.site.overview.domainsTitle));

    mockData.getSite.mockResolvedValueOnce({ ok: true, data: { ...SITE, phpVersion: null } });
    const nonPhpHtml = await overview();
    expect(mockApi.fetchServerAdminSite).toHaveBeenCalledTimes(2);
    expect(nonPhpHtml).toContain(en.site.overview.serverLabel);
    expect(nonPhpHtml).toContain('href="/admin/hosts/host_2"');
    expect(nonPhpHtml).toContain("worker-eu-01.example.test");
    expect(nonPhpHtml).toContain("EU Milan");
    expect(nonPhpHtml).not.toContain(`<h2 class="text-section font-semibold text-foreground">${en.site.overview.serverLabel}</h2>`);
    expect(nonPhpHtml.indexOf(en.site.overview.statusTitle)).toBeLessThan(nonPhpHtml.indexOf("worker-eu-01.example.test"));
    expect(nonPhpHtml.indexOf("worker-eu-01.example.test")).toBeLessThan(nonPhpHtml.indexOf(en.site.overview.domainsTitle));
  });

  it("omits the hosting server fact cleanly during a support visit when admin site read fails or hostHostname is absent", async () => {
    answerAs([]);
    mockData.getCustomerContext.mockResolvedValue({
      orgId: "org_o1",
      session: { csrfToken: "csrf-o1" },
      loadError: false,
      capabilities: { wordpressToolsAvailable: true },
      support: { organizationId: "org_o1", organizationName: "Acme", expiresAt: "2026-12-01T12:00:00.000Z" },
    });
    mockApi.fetchServerAdminSite.mockRejectedValueOnce(new Error("boom"));
    const failedHtml = await overview();
    expect(failedHtml).not.toContain("/admin/hosts/");
    expect(failedHtml).toContain(en.site.overview.statusTitle);

    mockApi.fetchServerAdminSite.mockResolvedValueOnce({ id: "site_o1" });
    const noHostHtml = await overview();
    expect(noHostHtml).not.toContain("/admin/hosts/");
  });
});
