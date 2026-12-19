import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostAllocationDto,
  HostDaemonHeartbeatDto,
  HostDto,
  HostTelemetryDto,
  SiteDetailDto,
  SiteDomainDto,
  SiteWordpressDto,
} from "@hosting-panel/contracts";

const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSite: vi.fn() }));
const mockApi = vi.hoisted(() => ({
  serverGet: vi.fn(),
  fetchServerOrgOperations: vi.fn(),
  fetchServerSiteDomains: vi.fn(),
  fetchServerMe: vi.fn(),
  fetchServerHost: vi.fn(),
  fetchServerHostAllocations: vi.fn(),
  fetchServerHostTelemetry: vi.fn(),
  fetchServerClusters: vi.fn(async () => []),
  fetchServerFaultDomains: vi.fn(async () => []),
  fetchServerAdminSites: vi.fn(async () => null),
  fetchServerHosts: vi.fn(async () => null),
  fetchServerAdminBackupTargets: vi.fn(async () => null),
}));
const mockLocale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));

vi.mock("@/lib/server-session", () => ({ getServerSession: vi.fn(async () => null) }));
vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("@/lib/server-api", () => mockApi);
vi.mock("@/i18n/server", () => ({ getRequestLocale: vi.fn(async () => mockLocale.current) }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import { en } from "@/i18n/en";
import { it as itCatalog } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { CertificatePill } from "@/components/customer/certificate-pill";
import { LocalTime, formatTime } from "@/components/shared/local-time";
import { format } from "@/i18n";
import SiteOverviewPage from "@/app/(customer)/sites/[siteId]/page";
import AdminHostDetailPage from "@/app/admin/hosts/[hostId]/page";

// Issue #318. 2026-11-22 10:00 UTC is 11:00 in Rome (CET, UTC+1). The pages are server components: the server does not
// know the reader's zone, so what it prints is UTC and says so; the browser then moves each time to the reader's zone.
const OP_AT = "2026-11-22T10:00:00.000Z";
const CHECK_AT = "2026-11-22T10:05:00.000Z";
const COLLECTED_AT = "2026-11-22T13:05:42.000Z";
const EXECUTOR_AT = "2026-11-22T13:05:30.000Z";
const AGENT_AT = "2026-11-22T13:04:10.000Z";
const ALLOC_AT = "2026-11-22T23:30:00.000Z";

const render = (element: ReactElement, locale: "en" | "it" = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: locale === "it" ? itCatalog : en, children: element }));
const textOf = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/**
 * Every element of an unrendered tree, in the order the page shows them: a component's props come first (a panel's actions,
 * a page header's status, the values of a list of facts), then its children.
 */
function walk(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (isValidElement(node)) {
    out.push(node);
    const { children, ...rest } = node.props as Record<string, unknown>;
    Object.values(rest).forEach((v) => walk(v, out));
    walk(children, out);
  } else if (node !== null && typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype) {
    Object.values(node).forEach((v) => walk(v, out));
  }
  return out;
}

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
/** What the browser shows once the page is mounted: the component called with stand-in hooks, in a fixed zone. */
function mountedIn(el: ReactElement, zone: string): string {
  const prev = internals.H;
  internals.H = { useState: () => [true, () => undefined], useEffect: () => undefined };
  try {
    const out = LocalTime({ ...(el.props as Parameters<typeof LocalTime>[0]), zone });
    return renderToStaticMarkup(out as never);
  } finally {
    internals.H = prev;
  }
}
const localTimes = (tree: ReactNode) => walk(tree).filter((e) => e.type === LocalTime);

const SITE = {
  id: "site_t1",
  organizationId: "org_t1",
  hostAllocationId: "alloc_t1",
  name: "Zone Site",
  slug: "zone-site",
  status: "ready",
  phpVersion: "8.4",
  siteType: "wordpress",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  services: [],
  domains: [],
  driftSummary: { totalServices: 0, inSyncCount: 0, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" },
} as unknown as SiteDetailDto;
const WORDPRESS = {
  backupsConfigured: true,
  state: { checkedAt: CHECK_AT, problem: null, coreVersion: "6.6.1", coreUpdate: null, updatesKnown: true, plugins: [], themes: [], administrators: [] },
  runningOperation: null,
  lastUpdate: null,
} as unknown as SiteWordpressDto;
const operation = {
  id: "op_1",
  organizationId: "org_t1",
  kind: "site.deploy",
  status: "succeeded",
  resourceType: "site",
  resourceId: "site_t1",
  requestedByUserId: null,
  errorCode: null,
  errorMessage: null,
  submittedAt: OP_AT,
  startedAt: null,
  completedAt: null,
  updatedAt: OP_AT,
  steps: [],
};
const siteParams = Promise.resolve({ siteId: "site_t1" });

const HOST = {
  id: "host_t1",
  name: "Zone host",
  hostname: "zone.example.test",
  ipv4Address: "192.0.2.10",
  ipv6Address: null,
  status: "ready",
  hostingMode: "shared",
  totalCpuMilli: 4000,
  totalMemoryBytes: "8589934592",
  totalStorageBytes: "107374182400",
  securityReviewed: true,
  sharedApproved: false,
  metadata: {},
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
} as unknown as HostDto;
const heartbeat = (component: string, version: string, lastSeenAt: string) =>
  ({ hostId: "host_t1", component, status: "online", version, lastSeenAt, telemetrySnapshot: {} }) as unknown as HostDaemonHeartbeatDto;
const TELEMETRY = {
  hostId: "host_t1",
  cpuUsagePercent: 10,
  memoryUsedBytes: "1073741824",
  memoryTotalBytes: "8589934592",
  storageUsedBytes: "10737418240",
  storageTotalBytes: "107374182400",
  uptimeSeconds: 3600,
  kernelVersion: "6.8.0",
  dockerEngineReachable: true,
  collectedAt: COLLECTED_AT,
} as unknown as HostTelemetryDto;
const ALLOCATION = {
  id: "alloc_t1",
  hostId: "host_t1",
  organizationId: "org_t1",
  status: "active",
  hostingMode: "shared",
  dedicatedScope: false,
  createdAt: ALLOC_AT,
  updatedAt: ALLOC_AT,
} as unknown as HostAllocationDto;
const hostParams = Promise.resolve({ hostId: "host_t1" });

describe("the site overview names the zone of its times (issue #318)", () => {
  beforeEach(() => {
    mockLocale.current = "en";
    mockData.getCustomerContext.mockResolvedValue({ orgId: "org_t1", session: { csrfToken: "c" }, loadError: false, capabilities: { wordpressToolsAvailable: true } });
    mockData.getSite.mockResolvedValue({ ok: true, data: SITE });
    mockApi.fetchServerOrgOperations.mockResolvedValue([operation]);
    mockApi.fetchServerSiteDomains.mockResolvedValue(null);
    mockApi.serverGet.mockResolvedValue({ ok: true, data: WORDPRESS });
  });
  afterEach(() => vi.clearAllMocks());

  it("the server render says UTC for the activity time and for the WordPress check, in both languages", async () => {
    const page = (await SiteOverviewPage({ params: siteParams })) as ReactElement;
    const html = render(page);
    expect(html).toContain(`<time dateTime="${OP_AT}" class="shrink-0 text-muted">Nov 22, 2026, 10:00 AM UTC</time>`);
    expect(textOf(html)).toContain("Up to date (checked Nov 22, 2026, 10:05 AM UTC).");

    mockLocale.current = "it";
    const italian = render((await SiteOverviewPage({ params: siteParams })) as ReactElement, "it");
    expect(italian).toContain(`<time dateTime="${OP_AT}" class="shrink-0 text-muted">22 nov 2026, 10:00 UTC</time>`);
    expect(textOf(italian)).toContain("Tutto aggiornato (controllo del 22 nov 2026, 10:05 UTC).");
  });

  it("once the page is mounted, both times are in the reader's zone, with its name, and are the same instants", async () => {
    const page = (await SiteOverviewPage({ params: siteParams })) as ReactElement;
    const times = localTimes(page);
    // The order of the two follows the page's layout, which is not what this is about: they are told apart by their instant.
    expect(times.map((e) => (e.props as { iso: string }).iso).sort()).toEqual([CHECK_AT, OP_AT].sort());
    const at = (iso: string) => times.find((e) => (e.props as { iso: string }).iso === iso) as ReactElement;
    const [check, activity] = [at(CHECK_AT), at(OP_AT)];
    expect(mountedIn(activity, "Europe/Rome")).toBe(`<time dateTime="${OP_AT}" class="shrink-0 text-muted">Nov 22, 2026, 11:00 AM GMT+1</time>`);
    expect(textOf(mountedIn(check, "Europe/Rome"))).toBe("Up to date (checked Nov 22, 2026, 11:05 AM GMT+1).");
  });
});

describe("the host page names the zone of its times (issue #318)", () => {
  beforeEach(() => {
    mockLocale.current = "en";
    mockApi.fetchServerHost.mockResolvedValue({ ok: true, data: HOST });
    mockApi.fetchServerMe.mockResolvedValue({ platformCapabilities: { runtimeBackend: "linux-systemd" } });
    mockApi.fetchServerHostAllocations.mockResolvedValue([ALLOCATION]);
    mockApi.fetchServerHostTelemetry.mockResolvedValue({
      runtimeBackend: "linux-systemd",
      telemetry: TELEMETRY,
      daemons: [heartbeat("docker_executor", "1.4.2", EXECUTOR_AT), heartbeat("host_agent", "2.0.1", AGENT_AT)],
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("the server render says UTC on the telemetry line and on both heartbeats, in the time-only form", async () => {
    const html = textOf(render((await AdminHostDetailPage({ params: hostParams })) as ReactElement));
    expect(html).toContain("Updated: 1:05:42 PM UTC");
    expect(html).toContain("v1.4.2 • seen at 1:05:30 PM UTC");
    expect(html).toContain("v2.0.1 • seen at 1:04:10 PM UTC");

    mockLocale.current = "it";
    const italian = textOf(render((await AdminHostDetailPage({ params: hostParams })) as ReactElement, "it"));
    expect(italian).toContain(`${itCatalog.admin.host.updatedAt.replace("{time}", "13:05:42 UTC")}`);
    expect(italian).toContain(itCatalog.admin.host.heartbeat.replace("{version}", "1.4.2").replace("{time}", "13:05:30 UTC"));
  });

  it("once mounted, the four times are in the reader's zone with its name, and the allocation's date moves with the zone", async () => {
    const page = (await AdminHostDetailPage({ params: hostParams })) as ReactElement;
    const times = localTimes(page);
    expect(times.map((e) => (e.props as { iso: string }).iso)).toEqual([COLLECTED_AT, EXECUTOR_AT, AGENT_AT, ALLOC_AT]);
    const shown = times.map((e) => textOf(mountedIn(e, "Europe/Rome")));
    expect(shown).toEqual([
      "Updated: 2:05:42 PM GMT+1",
      "v1.4.2 • seen at 2:05:30 PM GMT+1",
      "v2.0.1 • seen at 2:04:10 PM GMT+1",
      // 23:30 UTC is already the next day in Rome: a date without its zone would be read a day early.
      "Nov 23, 2026, 12:30 AM GMT+1",
    ]);
  });
});

describe("the certificate pill names the zone of its date (issue #318)", () => {
  // 02:00 UTC on 2 March is still the evening of 1 March in New York: the pill and the import dialog must agree on it.
  const ENDS_AT = "2026-03-02T02:00:00.000Z";
  const NOW = new Date("2026-02-01T00:00:00.000Z");
  const domain = (mode: "acme" | "manual"): SiteDomainDto =>
    ({
      id: "d1",
      hostname: "shop.example.com",
      isPrimary: true,
      routed: true,
      challenge: "http-01",
      dns: { status: "ok", checkedAt: null, nextCheckAt: null, observedA: [], observedAaaa: [] },
      certificate: { status: "active", problem: null, expiresAt: ENDS_AT, retryAt: null, trusted: true },
      tls: { mode, certificateId: null, versionId: null, state: null, problem: null },
    }) as unknown as SiteDomainDto;
  const pill = (d: SiteDomainDto, locale: "en" | "it") =>
    CertificatePill({ domain: d, primary: d, m: locale === "it" ? itCatalog : en, locale, now: NOW }) as ReactElement;

  it.each(["acme", "manual"] as const)("%s: the date is a <LocalTime> of the end instant, and the server render says UTC", (mode) => {
    const el = pill(domain(mode), "en");
    const [time] = localTimes(el);
    expect(time, "the date is rendered through LocalTime").toBeDefined();
    expect((time!.props as { iso: string }).iso).toBe(ENDS_AT);
    const text = textOf(render(el));
    expect(text).toContain("Mar 2, 2026");
    expect(text).toContain("UTC");
  });

  it.each([["en", en], ["it", itCatalog]] as const)("%s: once mounted, a reader in New York reads the evening before, with the zone's name", (locale, catalog) => {
    for (const mode of ["acme", "manual"] as const) {
      const [time] = localTimes(pill(domain(mode), locale));
      const sentence = mode === "manual" ? catalog.site.domains.pill.manual : catalog.site.domains.pill.validUntil;
      const shown = textOf(mountedIn(time!, "America/New_York"));
      expect(shown).toBe(format(sentence, { date: formatTime(ENDS_AT, locale, "America/New_York") }));
      // 1 March, not 2 March, and not a date alone
      expect(shown).toMatch(locale === "en" ? /Mar 1, 2026/ : /1 mar 2026/);
      expect(shown).toMatch(locale === "en" ? /9:00 PM/ : /21:00/);
    }
  });

  it("a certificate that is not working yet shows its state and no date", () => {
    const d = { ...domain("acme"), certificate: { ...domain("acme").certificate, status: "requested", expiresAt: null } } as SiteDomainDto;
    expect(localTimes(pill(d, "en"))).toEqual([]);
  });
});
