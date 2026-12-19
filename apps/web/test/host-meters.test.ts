// m30: the host page shows three levels (CPU, memory, storage) as meters. The Meter is pinned on its own in ui-page-parts;
// this pins the page that uses it: each level in the telemetry panel has one meter, named by the level's own label, and
// none of them writes the percent after the bar, because the level already shows it as its headline number.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostAllocationDto, HostDaemonHeartbeatDto, HostDto, HostTelemetryDto } from "@hosting-panel/contracts";

const mockApi = vi.hoisted(() => ({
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

vi.mock("@/lib/server-session", () => ({ getServerSession: vi.fn(async () => null) }));
vi.mock("@/lib/server-api", () => mockApi);
vi.mock("@/i18n/server", () => ({ getRequestLocale: vi.fn(async () => "en") }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

import { en } from "@/i18n/en";
import { format } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import AdminHostDetailPage from "@/app/admin/hosts/[hostId]/page";

const HOST = {
  id: "host_m1",
  name: "Meter host",
  hostname: "meter.example.test",
  ipv4Address: "192.0.2.20",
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

const telemetry = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    hostId: "host_m1",
    cpuUsagePercent: 37.4,
    memoryUsedBytes: "4294967296",
    memoryTotalBytes: "8589934592",
    storageUsedBytes: "96636764160",
    storageTotalBytes: "107374182400",
    uptimeSeconds: 3600,
    kernelVersion: "6.8.0",
    dockerEngineReachable: true,
    collectedAt: "2026-11-22T13:05:42.000Z",
    ...over,
  }) as unknown as HostTelemetryDto;

const render = (element: ReactElement) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: element }));
const params = Promise.resolve({ hostId: "host_m1" });

/** The opening tag of every meter on the page, with its attributes read into a map. */
function meters(html: string): Array<Record<string, string>> {
  return (html.match(/<div[^>]*role="meter"[^>]*>/g) ?? []).map((tag) =>
    Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!])),
  );
}

describe("the host page's three meters", () => {
  beforeEach(() => {
    mockApi.fetchServerHost.mockResolvedValue({ ok: true, data: HOST });
    mockApi.fetchServerMe.mockResolvedValue({ platformCapabilities: { runtimeBackend: "linux-systemd" } });
    mockApi.fetchServerHostAllocations.mockResolvedValue([] as HostAllocationDto[]);
    mockApi.fetchServerHostTelemetry.mockResolvedValue({
      runtimeBackend: "linux-systemd",
      telemetry: telemetry(),
      daemons: [] as HostDaemonHeartbeatDto[],
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("has one meter for the CPU, one for the memory and one for the storage, each named by its label", async () => {
    const html = render((await AdminHostDetailPage({ params })) as ReactElement);
    const found = meters(html);
    expect(found.map((meter) => meter["aria-label"])).toEqual([
      format(en.admin.host.cpuTitle, { n: HOST.totalCpuMilli / 1000 }),
      en.admin.host.ramTitle,
      en.admin.host.storageTitle,
    ]);
  });

  it("gives each meter the level its fact shows, rounded", async () => {
    const found = meters(render((await AdminHostDetailPage({ params })) as ReactElement));
    expect(found.map((meter) => [meter["aria-valuenow"], meter["aria-valuetext"]])).toEqual([
      ["37", "37%"],
      ["50", "50%"],
      ["90", "90%"],
    ]);
  });

  it("does not write the percent after a bar: the fact's headline number already does", async () => {
    const html = render((await AdminHostDetailPage({ params })) as ReactElement);
    // The three headlines are the only places a percent is written as text.
    expect(html.match(/>\d+(?:\.\d)?%<\/div>/g)).toEqual([">37.4%</div>", ">50%</div>", ">90%</div>"]);
    expect(html).not.toMatch(/<span[^>]*tabular-nums[^>]*>\d+%<\/span>/);
  });

  it("draws no meter when the host has no telemetry, and shows the static capacity instead", async () => {
    mockApi.fetchServerHostTelemetry.mockResolvedValue({ runtimeBackend: "linux-systemd", telemetry: null, daemons: [] });
    const html = render((await AdminHostDetailPage({ params })) as ReactElement);
    expect(meters(html)).toEqual([]);
  });

  it("holds a level of 0 as a level: an idle CPU is a meter at 0, not a missing one", async () => {
    mockApi.fetchServerHostTelemetry.mockResolvedValue({
      runtimeBackend: "linux-systemd",
      telemetry: telemetry({ cpuUsagePercent: 0, memoryUsedBytes: "0", storageUsedBytes: "0" }),
      daemons: [],
    });
    const found = meters(render((await AdminHostDetailPage({ params })) as ReactElement));
    expect(found.map((meter) => meter["aria-valuenow"])).toEqual(["0", "0", "0"]);
  });
});
