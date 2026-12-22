// The Server page (/admin/hosts/[hostId]) after the restyle of the Server and Updates pages: a page header with the server's
// name, its status as a pill and its mode and backend as tags (no back button); the telemetry and the configuration as two
// panels of facts; the allocations and the two services as panels too. Every status and mode is a word, never a code.
// The failed and the missing reads are in admin-failed-read-is-not-none and admin-missing-is-not-failed.
import fs from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_ALLOCATION_STATUSES, HOST_DAEMON_STATUSES, HOST_STATUSES, RUNTIME_BACKENDS } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { SharedReadinessPanel } from "@/components/admin/shared-readiness-panel";
import { Button } from "@/components/ui/button";
import { TabsContent } from "@/components/ui/tabs";
import { ALLOCATION_STATUS_TONE, HOST_STATUS_TONE, allocationStatusView, daemonStatusView, runtimeBackendLabel } from "@/lib/host-status";
import { els, mountWithHooks, textOf } from "./hook-runtime";
import { classesOf, classesOfText, unescape } from "./markup-helpers";

const fetchUpstream = vi.fn();
const mockLocale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...args: unknown[]) => fetchUpstream(...args),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => ({ accessToken: "tok", csrfToken: "csrf", user: { id: "usr_admin" } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => mockLocale.current }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/hosts/host_1",
}));

import AdminHostDetailPage, { generateMetadata } from "@/app/admin/hosts/[hostId]/page";

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;

const wordsOf = (m: typeof en) => ({ backends: m.admin.host.backends, unknown: m.admin.host.backendUnknown });

const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const host = (over: Record<string, unknown> = {}) => ({
  id: "host_1",
  name: "Host One",
  hostname: "host-1.example.test",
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
  ...over,
});
const telemetry = (over: Record<string, unknown> = {}) => ({
  hostId: "host_1",
  cpuUsagePercent: 37.4,
  memoryUsedBytes: "4294967296",
  memoryTotalBytes: "8589934592",
  storageUsedBytes: "53687091200",
  storageTotalBytes: "107374182400",
  uptimeSeconds: 90061,
  kernelVersion: "6.8.0",
  dockerEngineReachable: true,
  collectedAt: "2026-11-22T13:05:42.000Z",
  ...over,
});
const heartbeat = (component: string, status: string) => ({
  hostId: "host_1",
  component,
  status,
  version: "1.4.2",
  lastSeenAt: "2026-11-22T13:05:30.000Z",
  telemetrySnapshot: {},
});
const allocation = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  hostId: "host_1",
  organizationId: "org_1",
  status,
  hostingMode: "shared",
  dedicatedScope: false,
  createdAt: "2026-11-22T10:00:00.000Z",
  updatedAt: "2026-11-22T10:00:00.000Z",
  ...over,
});

type Served = {
  host?: Record<string, unknown>;
  backend?: string;
  telemetry?: unknown;
  daemons?: unknown[];
  allocations?: unknown[] | null;
  clusters?: unknown[] | null;
  faultDomains?: unknown[] | null;
  telemetryFails?: boolean;
};
const serve = ({
  host: h = host(),
  backend = "linux-systemd",
  telemetry: tel = telemetry(),
  daemons = [],
  allocations = [],
  clusters = [{ id: "cluster_default", name: "Primary Cluster", slug: "default", wireguardCidr: "10.200.0.0/24", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
  faultDomains = [{ id: "fd_se_mi", clusterId: "cluster_default", name: "ServerEasy Milan", slug: "servereasy-milan", providerLabel: "ServerEasy", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
  telemetryFails = false,
}: Served = {}) =>
  fetchUpstream.mockImplementation(async (p: string) => {
    if (p === "v1/hosts/host_1") return ok(h);
    if (p === "v1/me") return ok({ platformCapabilities: { runtimeBackend: backend } });
    if (p === "v1/hosts/host_1/telemetry") return telemetryFails ? { ok: false, status: 504, data: null, error: null } : ok({ hostId: "host_1", runtimeBackend: backend, telemetry: tel, daemons });
    if (p === "v1/hosts/host_1/allocations") return allocations === null ? { ok: false, status: 500, data: null, error: null } : ok(allocations);
    if (p === "v1/clusters") return clusters === null ? { ok: false, status: 500, data: null, error: null } : ok(clusters);
    if (p === "v1/fault-domains") return faultDomains === null ? { ok: false, status: 500, data: null, error: null } : ok(faultDomains);
    return { ok: false, status: 404, data: null, error: null };
  });

const wrap = (child: ReactNode, m: typeof en) => createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child });
const markup = (child: ReactNode, m: typeof en = en) => unescape(renderToStaticMarkup(wrap(child, m)));
const tree = async (m: typeof en = en) => {
  mockLocale.current = m === en ? "en" : "it";
  return (await AdminHostDetailPage({ params: Promise.resolve({ hostId: "host_1" }) })) as ReactElement;
};
/** The page as the browser first shows it: the overview tab. */
const page = async (m: typeof en = en) => markup(await tree(m), m);

/** The children of the tab with this value, which the page's Tabs only draw once it is chosen. */
const findTab = (node: ReactNode, value: string): ReactNode | undefined => {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findTab(n as ReactNode, value);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as { value?: string; children?: ReactNode };
  if (node.type === TabsContent && props.value === value) return props.children;
  return findTab(props.children, value);
};
const tab = async (value: string, m: typeof en = en) => markup(findTab(await tree(m), value) as ReactNode, m);

/** Every status pill of the markup, as its tone and its word. */
const pills = (out: string) =>
  [...out.matchAll(/<span(?=[\s>])[^>]*data-tone="(\w+)"[^>]*><span[^>]*><\/span>([^<]*)<\/span>/g)].map((p) => ({ tone: p[1]!, text: p[2]! }));
const header = (out: string) => /<header[\s\S]*?<\/header>/.exec(out)![0];
const sections = (out: string) => out.split("<section").slice(1);
const labels = (out: string) => [...out.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((d) => d[1]!);

beforeEach(() => {
  fetchUpstream.mockReset();
  mockLocale.current = "en";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the server page's header", () => {
  it("is a page header: one h1 with the server's name at the title size, and no back button", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const out = await page(m);
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(classesOf(out, "h1")).toContain("text-title");
      expect(out).toContain(">Host One</h1>");
      expect(out).not.toContain("text-2xl");
      expect(header(out)).not.toContain("<a ");
      expect(out).not.toContain('href="/admin/hosts"');
      expect(out).not.toMatch(/Back to servers|Torna ai server/);
      expect(out).not.toContain("lucide-arrow-left");
    }
  });

  it("puts the hostname and the address in the subtitle, in the code face", async () => {
    serve();
    const head = header(await page());
    expect(head).toMatch(/<p [^>]*>[\s\S]*<span class="font-mono">Hostname: host-1\.example\.test • IPv4: 192\.0\.2\.10<\/span>/);
    const it_ = header(await page(itMsgs));
    expect(it_).toContain(itMsgs.admin.host.hostLine.replace("{hostname}", "host-1.example.test").replace("{ip}", "192.0.2.10"));
  });

  it("says the status as a pill in its tone and its word, and never the code", async () => {
    for (const status of HOST_STATUSES) {
      serve({ host: host({ status }) });
      for (const [, m] of LOCALES) {
        const [first] = pills(header(await page(m)));
        expect(first, status).toEqual({ tone: HOST_STATUS_TONE[status], text: m.admin.hosts.statuses[status] });
        expect(first!.text, status).not.toBe(status);
      }
    }
  });

  it("reads a status the console does not know as an idle pill with the generic word", async () => {
    serve({ host: host({ status: "quarantined" }) });
    for (const [, m] of LOCALES) {
      const head = header(await page(m));
      expect(pills(head)[0]).toEqual({ tone: "idle", text: m.admin.hosts.unknown });
      expect(head).not.toContain("quarantined");
    }
  });

  it("downgrades a ready remote-outbound worker with a disconnected tunnel to a warning Disconnected pill", async () => {
    serve({
      host: host({
        status: "ready",
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    });
    for (const [, m] of LOCALES) {
      const head = header(await page(m));
      expect(pills(head)[0]).toEqual({ tone: "warn", text: m.admin.hosts.tunnel.disconnected });
      expect(pills(head)[0]?.text).not.toBe(m.admin.hosts.statuses.ready);
    }

    serve({
      host: host({
        status: "ready",
        transportMode: "remote-outbound",
        tunnelConnected: true,
      }),
    });
    expect(pills(header(await page()))[0]).toEqual({ tone: "ok", text: en.admin.hosts.statuses.ready });

    serve({
      host: host({
        status: "ready",
        transportMode: "local-uds",
        tunnelConnected: false,
      }),
    });
    expect(pills(header(await page()))[0]).toEqual({ tone: "ok", text: en.admin.hosts.statuses.ready });
  });

  it("shows the hosting mode as a tag in words and the backend as a tag, both beside the title and without a hue", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const head = header(await page(m));
      expect(head).toContain(`>${m.admin.hosts.modes.shared}</span>`);
      expect(head).not.toContain(">shared</span>");
      const word = m.admin.host.backends["linux-systemd"];
      expect(head).toContain(`>${word}</span>`);
      // A word, never the code, and not in the code face: it is a kind of runtime, not a value to copy.
      expect(head).not.toContain("linux-systemd");
      expect(head).not.toContain("backend:");
      expect(classesOfText(head, "span", word)).not.toContain("font-mono");
      expect(head).not.toMatch(/(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red)-\d/);
      // The title, the pill and the tags are one row; the tags come after the pill.
      expect(head.indexOf("</h1>")).toBeLessThan(head.indexOf("data-tone"));
      expect(head.indexOf("data-tone")).toBeLessThan(head.indexOf(m.admin.hosts.modes.shared));
    }
    serve({ host: host({ hostingMode: "dedicated" }) });
    expect(header(await page())).toContain(`>${en.admin.hosts.modes.dedicated}</span>`);
    serve({ host: host({ hostingMode: "exotic" }) });
    const unknown = header(await page());
    expect(unknown).toContain(`>${en.admin.hosts.unknown}</span>`);
    expect(unknown).not.toContain("exotic");
  });

  it("names the backend in a word of the console's language for each one it knows", async () => {
    const words = {
      en: { "linux-systemd": "Docker", "local-simulator": "Local simulator", disabled: "Engine off", unknown: "Unknown engine" },
      it: { "linux-systemd": "Docker", "local-simulator": "Simulatore locale", disabled: "Motore spento", unknown: "Motore sconosciuto" },
    };
    for (const [lang, m] of LOCALES) {
      for (const backend of ["linux-systemd", "local-simulator", "disabled"] as const) {
        serve({ backend });
        expect(m.admin.host.backends[backend]).toBe(words[lang][backend]);
        expect(header(await page(m))).toContain(`>${words[lang][backend]}</span>`);
      }
      expect(m.admin.host.backendUnknown).toBe(words[lang].unknown);
    }
  });

  it("says an engine it does not know as the generic word, never as the raw value", async () => {
    for (const [, m] of LOCALES) {
      serve({ backend: "quantum" });
      const head = header(await page(m));
      expect(head).toContain(`>${m.admin.host.backendUnknown}</span>`);
      expect(head).not.toContain("quantum");
    }
    expect(runtimeBackendLabel(wordsOf(en), "toString")).toBe(en.admin.host.backendUnknown);
    expect(runtimeBackendLabel(wordsOf(en), "linux-systemd")).toBe(en.admin.host.backends["linux-systemd"]);
  });

  it("names no backend when both reads of it failed", async () => {
    fetchUpstream.mockImplementation(async (p: string) => (p === "v1/hosts/host_1" ? ok(host()) : { ok: false, status: 500, data: null, error: null }));
    const head = header(await page());
    expect(head).not.toContain("backend:");
    for (const word of [...Object.values(en.admin.host.backends), en.admin.host.backendUnknown]) expect(head).not.toContain(`>${word}</span>`);
  });

  it("titles the tab Server in both languages, then the panel's name", async () => {
    fetchUpstream.mockResolvedValue(ok({ name: "Studio Rossi", accent: "blue" }));
    expect(await generateMetadata()).toEqual({ title: { absolute: "Server - Studio Rossi" } });
    mockLocale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Server - Studio Rossi" } });
  });
});

describe("the page's tabs", () => {
  it("are the plain list of DESIGN.md, not a grid of three equal cells: the labels take the room they need and the list scrolls on a phone", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const out = await page(m);
      const tag = /<div[^>]*role="tablist"[^>]*>/.exec(out)![0];
      const classes = unescape(/\sclass="([^"]*)"/.exec(tag)![1]!).split(/\s+/);
      for (const phone of ["max-w-full", "overflow-x-auto", "justify-start"]) expect(classes, phone).toContain(phone);
      for (const grid of ["grid", "grid-cols-3", "w-full", "max-w-lg", "justify-center"]) expect(classes, grid).not.toContain(grid);
      for (const label of [m.admin.host.tabOverview, m.admin.host.tabAllocations, m.admin.host.tabBoundaries]) expect(out).toContain(`>${label}</button>`);
    }
  });
});

describe("the overview panels", () => {
  it("renders telemetry, configuration, topology management, drain, and lifecycle panels in order, and no card", async () => {
    serve({ daemons: [heartbeat("docker_executor", "online"), heartbeat("host_agent", "online")] });
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const out = await page(m);
      const found = sections(out);
      expect(found).toHaveLength(5);
      expect(found[0]).toContain(`>${t.telemetryTitle}</h2>`);
      expect(found[0]).toContain(t.telemetryHint);
      expect(found[1]).toContain(`>${t.configTitle}</h2>`);
      expect(found[1]).toContain(t.configHint);
      expect(found[2]).toContain(`>${t.networkTitle}</h2>`);
      expect(found[2]).toContain(t.editTopologyButton);
      expect(found[3]).toContain(`>${m.admin.hosts.drain.title}</h2>`);
      expect(found[3]).toContain(m.admin.hosts.drain.drainButton);
      expect(found[4]).toContain(`>${t.dangerTitle}</h2>`);
      expect(found[4]).toContain(t.removeNodeButton);
      expect(out).not.toContain("text-card-foreground");
      expect(found[0]).not.toContain("<svg");
      expect(found[1]).not.toContain("<svg");
      expect(out).not.toMatch(/(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red|sky|violet)-\d/);
    }
  });

  it("holds the three levels in the telemetry panel's first facts, each with its meter, and no colon after a label", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const [telemetryPanel] = sections(await page(m));
      const first = /<dl[\s\S]*?<\/dl>/.exec(telemetryPanel!)![0];
      expect(labels(first)).toEqual([t.cpuTitle.replace("{n}", "4"), t.ramTitle, t.storageTitle]);
      expect(first.match(/role="meter"/g)).toHaveLength(3);
      expect(telemetryPanel!.match(/role="meter"/g)).toHaveLength(3);
      expect(first).toContain(">37.4%</div>");
      expect(first).toContain(">50%</div>");
    }
  });

  it("says the kernel, the uptime and the Docker engine as facts, and the engine as a pill", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const [telemetryPanel] = sections(await page(m));
      expect(labels(telemetryPanel!)).toEqual(expect.arrayContaining([t.kernel, t.uptime, t.docker]));
      expect(telemetryPanel).toContain(">6.8.0<");
      expect(telemetryPanel).toContain(">1d 1h 1m<");
      expect(pills(telemetryPanel!)).toContainEqual({ tone: "ok", text: t.reachable });
    }
    serve({ telemetry: telemetry({ dockerEngineReachable: false }) });
    expect(pills(sections(await page())[0]!)).toContainEqual({ tone: "down", text: en.admin.host.unreachable });
  });

  it("puts the time of the last reading in the telemetry panel's header, and nothing there without a reading", async () => {
    serve();
    const [withTime] = sections((await page()).replace(/\s+/g, " "));
    expect(withTime!.slice(0, withTime!.indexOf("<dl"))).toContain("Updated: 1:05:42 PM UTC");
    serve({ telemetry: null });
    expect(await page()).not.toContain("Updated:");
  });

  it("says each daemon's heartbeat as a pill in the tone of its status and in words, never the code", async () => {
    for (const status of HOST_DAEMON_STATUSES) {
      serve({ daemons: [heartbeat("docker_executor", status), heartbeat("host_agent", status)] });
      for (const [, m] of LOCALES) {
        const [telemetryPanel] = sections(await page(m));
        const wanted = { online: "ok", degraded: "warn", offline: "down" }[status];
        const mine = pills(telemetryPanel!).filter((p) => p.text === m.admin.host.daemonStatuses[status]);
        expect(mine, status).toEqual([
          { tone: wanted, text: m.admin.host.daemonStatuses[status] },
          { tone: wanted, text: m.admin.host.daemonStatuses[status] },
        ]);
        expect(labels(telemetryPanel!)).toEqual(expect.arrayContaining(["hp-docker-executor", "hp-host-agent"]));
        expect(telemetryPanel, status).toContain(m.admin.host.heartbeat.replace("{version}", "1.4.2").split("{time}")[0]);
      }
    }
  });

  it("says a daemon with no heartbeat is waiting, or disabled when the runtime is, as an idle pill", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const [telemetryPanel] = sections(await page(m));
      expect(pills(telemetryPanel!).filter((p) => p.text === m.admin.host.waiting)).toEqual([
        { tone: "idle", text: m.admin.host.waiting },
        { tone: "idle", text: m.admin.host.waiting },
      ]);
      expect(telemetryPanel).toContain(m.admin.host.noHeartbeat);
    }
    serve({ backend: "disabled", telemetry: null });
    const [off] = sections(await page());
    expect(pills(off!).filter((p) => p.text === en.admin.host.disabled)).toHaveLength(2);
  });

  it("reads a daemon status the console does not know as an idle pill with the generic word", async () => {
    serve({ daemons: [heartbeat("docker_executor", "melting"), heartbeat("host_agent", "online")] });
    const [telemetryPanel] = sections(await page());
    expect(pills(telemetryPanel!)).toContainEqual({ tone: "idle", text: en.admin.hosts.unknown });
    expect(telemetryPanel).not.toContain("melting");
  });

  it("without telemetry, shows the static capacity with no meter and the note under the facts", async () => {
    serve({ telemetry: null });
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const [telemetryPanel] = sections(await page(m));
      expect(telemetryPanel).not.toContain('role="meter"');
      expect(telemetryPanel).toContain(t.telemetryUnavailable);
      expect(telemetryPanel).toContain(">8.0 GB</dd>");
      expect(telemetryPanel).toContain(">100.0 GB</dd>");
      expect(telemetryPanel).toContain(`>${m.admin.hosts.vcpu.replace("{n}", "4")}</dd>`);
      expect(labels(telemetryPanel!)).not.toContain(t.kernel);
    }
  });

  it("puts the identity, reviews, multi-node topology, and NAT network profile in the configuration panel as facts", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const config = sections(await page(m))[1]!;
      expect(labels(config)).toEqual([
        t.uniqueId,
        t.ipv6,
        t.securityReview,
        t.sharedApproval,
        t.cluster,
        t.faultDomain,
        t.nodeRoles,
        t.fencingEpoch,
        t.transportMode,
        t.wireguardIp,
        t.outboundTunnel,
        t.networkExposure,
        t.privateIpv4,
        t.publicIpv4,
        t.wireguardEndpoint,
      ]);
      expect(config).toContain(">host_1<");
      expect(config).toContain(t.notConfigured);
      expect(config).toContain(`>${m.admin.hosts.unknown}</span>`);
      expect(pills(config)).toEqual([
        { tone: "ok", text: t.approved },
        { tone: "idle", text: t.sharedDisabled },
      ]);
    }
    serve({
      host: host({
        securityReviewed: false,
        ipv6Address: "2001:db8::1",
        clusterId: "cluster_default",
        faultDomainId: "fd_se_mi",
        faultDomainName: "ServerEasy Milan",
        nodeRoles: ["worker", "edge"],
        transportMode: "remote-outbound",
        wireguardIp: "10.200.0.2",
        networkExposure: "nat-port-forwarded",
        privateIpv4: "10.0.1.25",
        publicIpv4: "198.51.100.77",
        wireguardEndpoint: "198.51.100.77:51845",
        fencingEpoch: 3,
        tunnelConnected: true,
      }),
    });
    for (const [, m] of LOCALES) {
      const config = sections(await page(m))[1]!;
      expect(config).toContain("Primary Cluster");
      expect(config).toContain("ServerEasy Milan");
      expect(config).toContain("10.200.0.2");
      expect(config).toContain("10.0.1.25");
      expect(config).toContain("198.51.100.77");
      expect(config).toContain("198.51.100.77:51845");
      expect(config).toContain(">3<");
      expect(config).toContain(m.admin.hosts.roles.worker);
      expect(config).toContain(m.admin.hosts.roles.edge);
      expect(config).toContain(m.admin.hosts.transports["remote-outbound"]);
      expect(pills(config)).toContainEqual({ tone: "ok", text: m.admin.hosts.tunnel.connected });
      // Network exposure is a neutral Tag, never a warning StatusPill.
      const exposureWord = m.admin.hosts.networkExposures["nat-port-forwarded"];
      expect(config).toContain(`>${exposureWord}</span>`);
      expect(pills(config).map((p) => p.text)).not.toContain(exposureWord);
    }
    for (const exposure of ["public-direct", "nat-outbound"] as const) {
      serve({ host: host({ networkExposure: exposure }) });
      for (const [, m] of LOCALES) {
        const config = sections(await page(m))[1]!;
        const exposureWord = m.admin.hosts.networkExposures[exposure];
        expect(config).toContain(`>${exposureWord}</span>`);
        expect(pills(config).map((p) => p.text)).not.toContain(exposureWord);
      }
    }
    serve({
      host: host({
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    });
    const disconnectedConfig = sections(await page())[1]!;
    expect(pills(disconnectedConfig)).toContainEqual({ tone: "warn", text: en.admin.hosts.tunnel.disconnected });

    serve({
      host: host({
        transportMode: "local-uds",
        tunnelConnected: false,
      }),
    });
    const localConfig = sections(await page())[1]!;
    expect(pills(localConfig)).toContainEqual({ tone: "ok", text: en.admin.hosts.tunnel.local });
  });

  it("mounts HostDetailManagementControls with Edit topology and lifecycle danger zone, always fetching clusters and fault domains, and disables Remove on local-uds", async () => {
    serve({
      host: host({
        transportMode: "remote-outbound",
        tunnelConnected: true,
      }),
    });
    const remoteCallsBefore = fetchUpstream.mock.calls.length;
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const out = await page(m);
      const [, , topologyPanel, drainPanel, dangerPanel] = sections(out);
      expect(topologyPanel).toContain(t.editTopologyButton);
      expect(drainPanel).toContain(m.admin.hosts.drain.title);
      expect(drainPanel).toContain(m.admin.hosts.drain.drainButton);
      expect(dangerPanel).toContain(t.dangerTitle);
      expect(dangerPanel).toContain(t.dangerHint);
      expect(dangerPanel).toContain(t.removeNodeButton);
      expect(dangerPanel).not.toContain(t.dangerControlPlaneNote);
      const removeButtonTag = new RegExp(`<button[^>]*>[\\s\\S]*?${t.removeNodeButton}[\\s\\S]*?</button>`).exec(
        dangerPanel!,
      );
      expect(removeButtonTag).not.toBeNull();
      expect(removeButtonTag![0]).not.toMatch(/\bdisabled(?:=|(?=\s|>))/);
    }
    const calledPaths = fetchUpstream.mock.calls.slice(remoteCallsBefore).map((call) => call[0]);
    expect(calledPaths).toContain("v1/clusters");
    expect(calledPaths).toContain("v1/fault-domains");

    serve({
      host: host({
        transportMode: "local-uds",
        nodeRoles: ["control-plane", "worker"],
      }),
    });
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const [, , , drainPanel, dangerPanel] = sections(await page(m));
      expect(drainPanel).toContain(m.admin.hosts.drain.title);
      expect(drainPanel).toContain(m.admin.hosts.drain.drainButton);
      expect(dangerPanel).toContain(t.dangerControlPlaneNote);
      const removeButtonTag = new RegExp(`<button[^>]*>[\\s\\S]*?${t.removeNodeButton}[\\s\\S]*?</button>`).exec(
        dangerPanel!,
      );
      expect(removeButtonTag).not.toBeNull();
      expect(removeButtonTag![0]).toMatch(/\bdisabled(?:=""|(?=\s|>))/);
    }
  });

  it("writes no label of a fact with a colon, in either language", () => {
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      for (const label of [
        t.kernel,
        t.uptime,
        t.docker,
        t.uniqueId,
        t.ipv6,
        t.securityReview,
        t.sharedApproval,
        t.cluster,
        t.faultDomain,
        t.nodeRoles,
        t.fencingEpoch,
        t.transportMode,
        t.wireguardIp,
        t.outboundTunnel,
        t.networkExposure,
        t.privateIpv4,
        t.publicIpv4,
        t.wireguardEndpoint,
      ]) {
        expect(label).not.toMatch(/:\s*$/);
      }
    }
  });
});

describe("the allocations tab", () => {
  it("is one panel with the table, each status a pill in its tone and its word and the scope a tag", async () => {
    serve({ allocations: HOST_ALLOCATION_STATUSES.map((s, i) => allocation(`alloc_${s}`, s, { dedicatedScope: i === 0 })) });
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const out = await tab("allocations", m);
      expect(sections(out)).toHaveLength(1);
      expect(out).toContain(`>${t.allocTitle}</h2>`);
      expect(out).toContain(t.allocHint);
      expect(pills(out)).toEqual(HOST_ALLOCATION_STATUSES.map((s) => ({ tone: ALLOCATION_STATUS_TONE[s], text: t.allocStatuses[s] })));
      expect(out).toContain(`>${t.exclusive}</span>`);
      expect(out).toContain(`>${t.shared}</span>`);
      for (const s of HOST_ALLOCATION_STATUSES) expect(out).not.toContain(`>${s}</`);
      expect(out).not.toContain("<svg");
    }
  });

  it("an allocation of a status the console does not know is an idle pill with the generic word", async () => {
    serve({ allocations: [allocation("alloc_x", "frozen")] });
    const out = await tab("allocations");
    expect(pills(out)).toEqual([{ tone: "idle", text: en.admin.hosts.unknown }]);
    expect(out).not.toContain("frozen");
  });

  it("an empty list is an empty state and no table; a failed read is the load error and no empty state", async () => {
    serve({ allocations: [] });
    for (const [, m] of LOCALES) {
      const out = await tab("allocations", m);
      expect(out).toContain(m.admin.host.allocEmpty);
      expect(out).toContain("border-dashed");
      expect(out).not.toContain("<table");
    }
    serve({ allocations: null });
    const failed = await tab("allocations");
    expect(failed).toContain(en.shell.loadErrorTitle);
    expect(failed).not.toContain(en.admin.host.allocEmpty);
    expect(failed).not.toContain("<table");
  });

  it("lists the id, the organisation, the status, the scope and the date, in that order", async () => {
    serve({ allocations: [allocation("alloc_1", "active")] });
    const out = await tab("allocations");
    const heads = [...out.matchAll(/<th(?:[^>"]|"[^"]*")*>([^<]*)<\/th>/g)].map((h) => h[1]);
    expect(heads).toEqual([en.admin.host.allocId, en.admin.host.allocOrg, en.admin.host.allocStatus, en.admin.host.allocScope, en.admin.host.allocCreated]);
    expect(out).toContain("alloc_1");
    expect(out).toContain("org_1");
  });
});

describe("the services tab", () => {
  it("is two panels, one per service, each saying whether its runtime is active, and no coloured card", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const t = m.admin.host;
      const out = await tab("boundaries", m);
      const found = sections(out);
      // The two services, shared readiness diagnostics, then the three panels of the actions.
      expect(found.length).toBe(6);
      // The two services side by side at the recipe's grid gap, 20 px.
      expect(out).toContain('<div class="grid gap-5 md:grid-cols-2">');
      expect(found[0]).toContain(`>${t.executorTitle}</h2>`);
      expect(found[0]).toContain(t.executorBody);
      expect(found[1]).toContain(`>${t.agentTitle}</h2>`);
      expect(found[1]).toContain(t.agentBody);
      expect(found[2]).toContain(`>${t.sharedReadiness.title}</h2>`);
      expect(found[2]).toContain(t.sharedReadiness.checkButton);
      // The engine is named as the header names it, not as the code.
      const active = t.runtimeActive.replace("{backend}", t.backends["linux-systemd"]);
      expect(active).not.toContain("linux-systemd");
      expect(pills(found[0]!)).toEqual([{ tone: "ok", text: active }]);
      expect(pills(found[1]!)).toEqual([{ tone: "ok", text: active }]);
      expect(out).not.toMatch(/(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red|sky|violet)-\d/);
    }
  });

  it("says a disabled runtime is planned, as an idle pill", async () => {
    serve({ backend: "disabled", telemetry: null });
    const [executor, agent] = sections(await tab("boundaries"));
    expect(pills(executor!)).toEqual([{ tone: "idle", text: en.admin.host.runtimePlanned }]);
    expect(pills(agent!)).toEqual([{ tone: "idle", text: en.admin.host.runtimePlanned }]);
  });

  it("says the load error, and the actions without a backend, when both reads of the runtime failed", async () => {
    fetchUpstream.mockImplementation(async (p: string) =>
      p === "v1/hosts/host_1" ? ok(host()) : p === "v1/hosts/host_1/allocations" ? ok([]) : { ok: false, status: 500, data: null, error: null },
    );
    const out = await tab("boundaries");
    expect(out).toContain(en.shell.loadErrorTitle);
    expect(out).not.toContain(en.admin.host.runtimePlanned);
    expect(out).not.toContain("backend:");
    for (const word of Object.values(en.admin.host.backends)) expect(out).not.toContain(word);
  });

  it("surfaces descriptive API error details in SharedReadinessPanel via resolveAdminApiError", async () => {
    const concreteMessage = "Host agent socket /run/hp/host-agent.sock timed out during quota probe.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "HOST_AGENT_UNAVAILABLE",
              message: concreteMessage,
              details: [],
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const mounted = mountWithHooks(
      SharedReadinessPanel,
      { hostId: "host_1", initialNodePoolId: null, initialReport: null },
      en,
    );
    const checkBtn = els(mounted.tree).find(
      (e) => e.type === Button && textOf(e).includes(en.admin.host.sharedReadiness.checkButton),
    )!;
    await (checkBtn.props.onClick as () => Promise<void>)();
    mounted.render();

    const html = markup(mounted.tree, en);
    expect(html).toContain(concreteMessage);
    expect(html).not.toContain(en.errors.generic);
  });
});

describe("the actions on the services tab", () => {
  it("are three panels, each titled, with every button and its text kept, and no icon of its own hue", async () => {
    serve();
    for (const [, m] of LOCALES) {
      const t = m.admin.actions;
      const [, , , gating = "", maintenance = "", security = ""] = sections(await tab("boundaries", m));
      expect(gating).toContain(`>${t.gatingTitle}</h2>`);
      expect(gating).toContain(t.gatingHint);
      expect(gating).toContain(t.gatingButton);
      // The button is in the panel's header, with the other panels' buttons; with no result the panel is the header alone.
      const actions = /<div class="flex flex-wrap items-center gap-2 sm:shrink-0">([\s\S]*?)<\/div>/.exec(gating);
      expect(actions, "the gating panel's actions").not.toBeNull();
      expect(actions![1]).toContain("<button");
      expect(actions![1]).toContain(t.gatingButton);
      expect(classesOf(gating.slice(gating.indexOf("<div")), "div")).not.toContain("border-b");
      expect(gating).not.toContain("space-y-3");
      expect(maintenance).toContain(`>${t.maintSectionTitle}</h2>`);
      expect(maintenance).toContain(t.maintSectionHint);
      // The header says which engine the server runs, once; the panel does not repeat it as a tag.
      for (const word of Object.values(m.admin.host.backends)) expect(maintenance).not.toContain(`>${word}</span>`);
      expect(maintenance).not.toContain("backend:");
      for (const key of ["collectDiagnostics", "verifyStorage", "refreshInventory"] as const) expect(maintenance).toContain(t[key].label);
      expect(maintenance.match(new RegExp(`>${t.run}<`, "g"))).toHaveLength(3);
      expect(maintenance).toContain(t.forbiddenButton);
      expect(security).toContain(`>${t.secSectionTitle}</h2>`);
      expect(security).toContain(t.secSectionHint);
      expect(security.match(new RegExp(`>${t.runPolicy}<`, "g"))).toHaveLength(2);
    }
  });

  it("have no raw colour and no hand-made heading in their source", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/components/admin/host-detail-actions.tsx"), "utf-8");
    expect(src).not.toMatch(/\b(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red)-\d/);
    expect(src).not.toContain("text-destructive");
    expect(src).not.toContain("bg-card");
    expect(src).not.toContain("bg-background");
    expect(src).not.toContain("<h4");
    // The backend is the header's; the panels do not repeat it, so the component takes no backend and draws no tag.
    expect(src).not.toContain("runtimeBackend");
    expect(src).not.toContain("components/ui/badge");
  });
});

describe("the words and the source of the page", () => {
  it("has a word for every daemon status and every allocation status the contracts allow, in both languages", () => {
    for (const [, m] of LOCALES) {
      expect(Object.keys(m.admin.host.daemonStatuses).sort()).toEqual([...HOST_DAEMON_STATUSES].sort());
      expect(Object.keys(m.admin.host.allocStatuses).sort()).toEqual([...HOST_ALLOCATION_STATUSES].sort());
      expect(Object.keys(m.admin.host.backends).sort()).toEqual([...RUNTIME_BACKENDS].sort());
    }
  });

  it("gives a status its tone and its word through the helpers, and the generic word for one it does not know", () => {
    const words = { statuses: en.admin.host.allocStatuses, unknown: "Unknown" };
    expect(allocationStatusView(words, "active")).toEqual({ tone: "ok", label: "Active" });
    expect(allocationStatusView(words, "pending")).toEqual({ tone: "busy", label: "Pending" });
    expect(allocationStatusView(words, "toString")).toEqual({ tone: "idle", label: "Unknown" });
    const daemon = { statuses: en.admin.host.daemonStatuses, waiting: "waiting", disabled: "disabled", unknown: "Unknown" };
    expect(daemonStatusView(daemon, "online", true)).toEqual({ tone: "ok", label: en.admin.host.daemonStatuses.online });
    expect(daemonStatusView(daemon, "offline", true).tone).toBe("down");
    expect(daemonStatusView(daemon, undefined, true)).toEqual({ tone: "idle", label: "waiting" });
    expect(daemonStatusView(daemon, undefined, false)).toEqual({ tone: "idle", label: "disabled" });
    expect(daemonStatusView(daemon, "constructor", true)).toEqual({ tone: "idle", label: "Unknown" });
  });

  it("has no raw colour, no card, no hand-made heading and no icon in the page's source", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/app/admin/hosts/[hostId]/page.tsx"), "utf-8");
    expect(src).not.toMatch(/\b(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red)-\d/);
    expect(src).not.toContain("@/components/ui/card");
    expect(src).not.toContain("<h1");
    expect(src).not.toContain("lucide-react");
    expect(src).not.toContain("text-2xl");
  });
});
