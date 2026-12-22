// The Server list (/admin/hosts) with 4-tab infrastructure navigation, one row of summary facts,
// and a streamlined 5-column + RowActions servers table. Failed read and empty list basics also live
// in admin-failed-read-is-not-none.test.ts.
import fs from "node:fs";
import path from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTING_MODES, HOST_STATUSES } from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { HOST_STATUS_TONE } from "@/lib/host-status";
import { classesOf, unescape } from "./markup-helpers";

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
  usePathname: () => "/admin/hosts",
}));

import AdminHostsPage, { dynamic, generateMetadata } from "@/app/admin/hosts/page";

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;

const NOW = "2026-11-01T00:00:00.000Z";

const CLUSTER = {
  id: "cluster_default",
  name: "Primary EU Milan",
  slug: "default",
  region: "eu-south-milan",
  wireguardCidr: "10.200.0.0/24",
  wireguardListenPort: 51820,
  wireguardMtu: 1420,
  createdAt: NOW,
  updatedAt: NOW,
};

const FD = {
  id: "fd_default",
  clusterId: "cluster_default",
  name: "ServerEasy Milan",
  slug: "servereasy-milan",
  providerLabel: "ServerEasy",
  createdAt: NOW,
};

const POOL = {
  id: "pool_default",
  clusterId: "cluster_default",
  name: "Default Dedicated",
  slug: "default-dedicated",
  isolationPolicy: "dedicated",
  dedicatedOrganizationId: null,
  allowCustomCompose: true,
  status: "active",
  nodeCount: 1,
  sharedReadyNodeCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const ENROLLMENT = {
  id: "enr_1",
  clusterId: "cluster_default",
  faultDomainId: "fd_default",
  label: "worker-mi-02",
  intendedRoles: ["worker"],
  status: "pending",
  expiresAt: "2026-12-31T00:00:00.000Z",
  consumedHostId: null,
  createdAt: NOW,
  consumedAt: null,
};

const host = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Host ${id}`,
  hostname: `${id}.example.test`,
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
  ...over,
});

const serve = (
  hosts: unknown[],
  extra: {
    clusters?: unknown[];
    faultDomains?: unknown[];
    pools?: unknown[];
    enrollments?: unknown[];
  } = {},
) =>
  fetchUpstream.mockImplementation(async (p: string) => {
    if (p === "v1/hosts") return { ok: true, status: 200, data: { data: hosts } };
    if (p === "v1/clusters" && extra.clusters) return { ok: true, status: 200, data: { data: extra.clusters } };
    if (p === "v1/fault-domains" && extra.faultDomains) return { ok: true, status: 200, data: { data: extra.faultDomains } };
    if (p === "v1/node-pools" && extra.pools) return { ok: true, status: 200, data: { data: extra.pools } };
    if (p === "v1/nodes/enrollments" && extra.enrollments) return { ok: true, status: 200, data: { data: extra.enrollments } };
    return { ok: false, status: 404, data: null, error: null };
  });

const page = async (m: typeof en = en, tab?: string) => {
  mockLocale.current = m === en ? "en" : "it";
  const el = (await AdminHostsPage(
    tab === undefined ? undefined : { searchParams: Promise.resolve({ tab }) },
  )) as ReactElement;
  return unescape(
    renderToStaticMarkup(
      createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: el }),
    ),
  );
};

/** The first section (registered servers panel on the default tab). */
const hostsSection = (markup: string) => {
  const start = markup.indexOf("<section");
  const end = markup.indexOf("</section>", start);
  return markup.slice(start, end + "</section>".length);
};

/** The head cells and the body rows of the table, each cell as its opening tag's classes and its inner markup. */
const table = (markup: string) => {
  const cell = (tag: "th" | "td", from: string) =>
    [...from.matchAll(new RegExp(`<${tag}(?=[\\s>])((?:[^>"]|"[^"]*")*)>([\\s\\S]*?)</${tag}>`, "g"))].map((c) => ({
      classes: (/class="([^"]*)"/.exec(c[1]!)?.[1] ?? "").split(/\s+/),
      html: c[2]!,
      text: c[2]!.replace(/<[^>]*>/g, ""),
    }));
  const head = /<thead[\s\S]*?<\/thead>/.exec(markup)?.[0] ?? "";
  const body = /<tbody[\s\S]*?<\/tbody>/.exec(markup)?.[0] ?? "";
  return { head: cell("th", head), rows: [...body.matchAll(/<tr[\s\S]*?<\/tr>/g)].map((r) => cell("td", r[0])) };
};

beforeEach(() => {
  fetchUpstream.mockReset();
  mockLocale.current = "en";
});

const activeTabLink = (markup: string, href: string, label: string) => {
  const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<a([^>]*)>${escapedLabel}</a>`).exec(markup);
  return match !== null && new RegExp(`href="${escapedHref}"`).test(match[1]!) && match[1]!.includes('aria-current="page"');
};

describe("the infrastructure 4-tab layout and routing", () => {
  it("renders all four LinkTabs and switches active panel via ?tab=", async () => {
    serve([host("host_1", { clusterId: "cluster_default", faultDomainId: "fd_default" })], {
      clusters: [CLUSTER],
      faultDomains: [FD],
      pools: [POOL],
      enrollments: [ENROLLMENT],
    });

    for (const [, m] of LOCALES) {
      const t = m.admin.hosts;

      // Default tab: servers
      const serversOut = await page(m);
      expect(serversOut).toContain(`aria-label="${t.tabs.label}"`);
      expect(activeTabLink(serversOut, "/admin/hosts", t.tabs.servers)).toBe(true);
      expect(serversOut).toContain(`href="/admin/hosts?tab=clusters"`);
      expect(serversOut).toContain(`href="/admin/hosts?tab=pools"`);
      expect(serversOut).toContain(`href="/admin/hosts?tab=onboarding"`);
      expect(serversOut.match(/<section/g)).toHaveLength(1);
      expect(serversOut).toContain(`>${t.listTitle}</h2>`);
      expect(serversOut).not.toContain(`>${t.pools.title}</h2>`);
      expect(serversOut).not.toContain(`>${t.enrollments.title}</h2>`);

      // Clusters tab
      const clustersOut = await page(m, "clusters");
      expect(activeTabLink(clustersOut, "/admin/hosts?tab=clusters", t.tabs.clusters)).toBe(true);
      expect(clustersOut.match(/<section/g)).toHaveLength(2);
      expect(clustersOut).toContain(`>${t.clusters.title}</h2>`);
      expect(clustersOut).toContain(`>${t.clusters.faultDomainsTitle}</h2>`);
      expect(clustersOut).toContain("Primary EU Milan");
      expect(clustersOut).toContain("ServerEasy Milan");

      // Pools tab
      fetchUpstream.mockClear();
      const poolsOut = await page(m, "pools");
      expect(activeTabLink(poolsOut, "/admin/hosts?tab=pools", t.tabs.pools)).toBe(true);
      expect(poolsOut).toContain(`>${t.pools.title}</h2>`);
      expect(poolsOut).toContain("Default Dedicated");
      expect(fetchUpstream).not.toHaveBeenCalledWith("v1/fault-domains", expect.anything());

      // Onboarding tab
      const onboardingOut = await page(m, "onboarding");
      expect(activeTabLink(onboardingOut, "/admin/hosts?tab=onboarding", t.tabs.onboarding)).toBe(true);
      expect(onboardingOut).toContain(`>${t.enrollments.title}</h2>`);
      expect(onboardingOut).toContain("worker-mi-02");

      // Unknown tab falls back cleanly to servers
      const fallbackOut = await page(m, "unknown-tab");
      expect(activeTabLink(fallbackOut, "/admin/hosts", t.tabs.servers)).toBe(true);
      expect(fallbackOut).toContain(`>${t.listTitle}</h2>`);
    }
  });
});

describe("the server list's header and facts", () => {
  it("is a page header: one h1 at the title size, the subtitle under it", async () => {
    serve([host("host_1")]);
    for (const [, m] of LOCALES) {
      const out = await page(m);
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(classesOf(out, "h1")).toContain("text-title");
      expect(out).toContain(`>${m.admin.hosts.title}</h1>`);
      expect(out).toContain(m.admin.hosts.subtitle);
      expect(out).not.toContain("text-2xl");
    }
  });

  it("shows the four figures as one row of facts: servers, CPU, topology and hosting mode", async () => {
    serve([host("host_1"), host("host_2", { totalCpuMilli: 2500 })]);
    for (const [, m] of LOCALES) {
      const t = m.admin.hosts;
      const out = await page(m);
      expect(out.match(/<dl/g)).toHaveLength(1);
      for (const [label, value, note] of [
        [t.total, "2", t.totalNote],
        [t.cpu, t.vcpu.replace("{n}", "6.5"), t.cpuNote],
        [t.topology, t.topologyMany.replace("{n}", "0"), t.clustersMany.replace("{n}", "0")],
        [t.mode, t.modeValue, t.modeNote],
      ] as const) {
        expect(out, label).toContain(`<dt class="text-label font-medium text-muted-2">${label}</dt>`);
        expect(out, value).toContain(`>${value}</dd>`);
        expect(out, note).toContain(`>${note}</dd>`);
      }
    }
  });

  it("puts the facts above the table inside the servers panel", async () => {
    serve([host("host_1")]);
    const out = await page();
    expect(out.match(/<section/g)).toHaveLength(1);
    expect(out).toContain(`>${en.admin.hosts.listTitle}</h2>`);
    expect(out).toContain(en.admin.hosts.listHint);
    const section = hostsSection(out);
    expect(section.indexOf("<dl")).toBeGreaterThan(-1);
    expect(section.indexOf("<dl")).toBeLessThan(section.indexOf("<table"));
  });

  it("draws no raw palette hues and no card", async () => {
    serve([host("host_1"), host("host_2", { securityReviewed: false })]);
    for (const [, m] of LOCALES) {
      const out = await page(m);
      expect(out).not.toMatch(/(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red|sky|violet)-\d/);
      expect(out).not.toContain("text-card-foreground");
    }
  });
});

describe("the streamlined 5-column + RowActions servers table", () => {
  it("renders the 5 readable columns plus the RowActions column and links the server name", async () => {
    serve(
      [
        host("host_1", {
          clusterId: "cluster_default",
          faultDomainId: "fd_default",
          nodeRoles: ["control-plane", "edge"],
          transportMode: "local-uds",
          wireguardIp: "10.200.0.1",
        }),
        host("host_2", {
          clusterId: "cluster_default",
          faultDomainId: "fd_default",
          nodeRoles: ["worker"],
          transportMode: "remote-outbound",
          tunnelConnected: true,
        }),
      ],
      { clusters: [CLUSTER], faultDomains: [FD] },
    );

    for (const [, m] of LOCALES) {
      const t = m.admin.hosts;
      const out = hostsSection(await page(m));
      const { head, rows } = table(out);
      expect(head.map((h) => h.text)).toEqual([
        t.colHost,
        t.colStatus,
        t.colTopology,
        t.colRoles,
        t.colNetwork,
        t.colActions,
      ]);
      expect(rows).toHaveLength(2);
      for (const [i, id] of ["host_1", "host_2"].entries()) {
        const name = rows[i]![0]!.html;
        expect(name).toMatch(new RegExp(`<a [^>]*href="/admin/hosts/${id}"[^>]*>Host ${id}</a>`));
        expect(name).toContain(`${id}.example.test`);
        expect(rows[i]![2]!.text).toContain("Primary EU Milan");
        expect(rows[i]![2]!.text).toContain("ServerEasy Milan");
        expect(rows[i]![5]!.html).toContain(t.hostActions.actionsFor.replace("{name}", `Host ${id}`));
        expect(rows[i]).toHaveLength(head.length);
      }
      expect(rows[0]![3]!.text).toContain(t.roles["control-plane"]);
      expect(rows[0]![3]!.text).toContain(t.roles.edge);
      expect(rows[1]![3]!.text).toContain(t.roles.worker);
    }
  });

  it("gives the name link the focus ring and no outline-none", async () => {
    serve([host("host_1")]);
    const link = /<a [^>]*href="\/admin\/hosts\/host_1"[^>]*>/.exec(await page())![0];
    const classes = classesOf(link, "a");
    for (const token of [
      "font-medium",
      "text-foreground",
      "hover:underline",
      "focus-visible:outline-2",
      "focus-visible:outline-ring",
    ]) {
      expect(classes, token).toContain(token);
    }
    expect(classes).not.toContain("outline-none");
  });

  it("says each status in words, in the tone of its meaning, and overrides ready to warn Disconnected when a remote tunnel is offline", async () => {
    serve([
      ...HOST_STATUSES.map((status) => host(`h_${status}`, { status })),
      host("h_disconnected", {
        status: "ready",
        transportMode: "remote-outbound",
        tunnelConnected: false,
      }),
    ]);
    for (const [, m] of LOCALES) {
      const { rows } = table(await page(m));
      expect(rows).toHaveLength(HOST_STATUSES.length + 1);
      for (const [i, status] of HOST_STATUSES.entries()) {
        const cell = rows[i]![1]!;
        expect(cell.html, status).toContain(`data-tone="${HOST_STATUS_TONE[status]}"`);
        expect(cell.text, status).toBe(m.admin.hosts.statuses[status]);
        expect(cell.text, status).not.toBe(status);
      }
      const disconnectedCell = rows[HOST_STATUSES.length]![1]!;
      expect(disconnectedCell.html).toContain('data-tone="warn"');
      expect(disconnectedCell.text).toBe(m.admin.hosts.tunnel.disconnected);
      expect(disconnectedCell.text).not.toBe(m.admin.hosts.statuses.ready);
    }
  });

  it("names the states in the words the brief settled: Ready, Under maintenance, Pronto, In manutenzione", () => {
    expect(en.admin.hosts.statuses.ready).toBe("Ready");
    expect(en.admin.hosts.statuses.maintenance).toBe("Under maintenance");
    expect(itMsgs.admin.hosts.statuses.ready).toBe("Pronto");
    expect(itMsgs.admin.hosts.statuses.maintenance).toBe("In manutenzione");
    expect(HOST_STATUS_TONE.ready).toBe("ok");
    expect(HOST_STATUS_TONE.maintenance).toBe("warn");
  });

  it("reads a status the console does not know as an idle pill with a generic word, never the code", async () => {
    serve([host("host_x", { status: "quarantined" })]);
    for (const [, m] of LOCALES) {
      const out = await page(m);
      const cell = table(out).rows[0]![1]!;
      expect(cell.html).toContain('data-tone="idle"');
      expect(cell.text).toBe(m.admin.hosts.unknown);
      expect(out).not.toContain("quarantined");
    }
  });

  it("renders NAT exposure tags, WireGuard IP subtitle, and LAN IP subtitle for port-forwarded hosts", async () => {
    serve([
      host("h_pub", {
        networkExposure: "public-direct",
        publicIpv4: "203.0.113.10",
        wireguardIp: "10.200.0.1",
      }),
      host("h_nat", {
        networkExposure: "nat-outbound",
        privateIpv4: "10.0.1.25",
        publicIpv4: null,
        wireguardIp: "10.200.0.2",
      }),
      host("h_pf", {
        networkExposure: "nat-port-forwarded",
        publicIpv4: "203.0.113.50",
        privateIpv4: "192.168.1.50",
        wireguardIp: "10.200.0.3",
      }),
      host("h_local", {
        transportMode: "local-uds",
        ipv4Address: "198.51.100.5",
      }),
    ]);

    for (const [, m] of LOCALES) {
      const t = m.admin.hosts;
      const { rows } = table(hostsSection(await page(m)));

      expect(rows[0]![4]!.text).toContain("203.0.113.10");
      expect(rows[0]![4]!.text).toContain(t.networkExposures["public-direct"]);
      expect(rows[0]![4]!.text).toContain("WG 10.200.0.1");

      expect(rows[1]![4]!.text).toContain("10.0.1.25");
      expect(rows[1]![4]!.text).toContain(t.networkExposures["nat-outbound"]);
      expect(rows[1]![4]!.text).toContain("WG 10.200.0.2");

      expect(rows[2]![4]!.text).toContain("203.0.113.50");
      expect(rows[2]![4]!.text).toContain(t.networkExposures["nat-port-forwarded"]);
      expect(rows[2]![4]!.text).toContain("WG 10.200.0.3");
      expect(rows[2]![4]!.text).toContain("LAN 192.168.1.50");

      expect(rows[3]![4]!.text).toContain("198.51.100.5");
      expect(rows[3]![4]!.text).toContain(t.hostActions.localNode);
    }
  });

  it("keeps the name, status and actions on a phone: topology, roles and network hide on both head and cells", async () => {
    serve([host("host_1"), host("host_2")]);
    const { head, rows } = table(hostsSection(await page()));
    const hides = [
      "",
      "",
      "hidden md:table-cell",
      "hidden md:table-cell",
      "hidden sm:table-cell",
      "",
    ];
    for (const [i, hide] of hides.entries()) {
      const want = hide === "" ? [] : hide.split(" ");
      for (const cell of [head[i]!, ...rows.map((r) => r[i]!)]) {
        if (hide === "") {
          expect(cell.classes.filter((c) => c === "hidden" || c.endsWith(":table-cell")), `column ${i}`).toEqual([]);
        } else {
          for (const token of want) expect(cell.classes, `column ${i}`).toContain(token);
        }
      }
    }
  });

  it("falls back to monospace raw clusterId/faultDomainId when names are unresolved, and Unassigned only when empty", async () => {
    serve([
      host("h_raw", { clusterId: "cluster_orphan_1", faultDomainId: "fd_orphan_1" }),
      host("h_none", {}),
    ]);
    const { rows } = table(hostsSection(await page(en)));
    expect(rows[0]![2]!.html).toContain('font-mono text-foreground">cluster_orphan_1');
    expect(rows[0]![2]!.html).toContain('font-mono text-caption text-muted">fd_orphan_1');
    expect(rows[0]![2]!.text).not.toContain(en.admin.hosts.notAssigned);
    expect(rows[1]![2]!.text).toContain(en.admin.hosts.notAssigned);
  });

  it("says there is no server in an empty state when the list is empty, keeping the facts", async () => {
    serve([]);
    for (const [, m] of LOCALES) {
      const out = await page(m);
      expect(out).toContain(`>${m.admin.hosts.empty}</p>`);
      expect(out).toContain(m.admin.hosts.total);
      expect(hostsSection(out)).not.toContain("<table");
    }
  });
});

describe("the server list's address and tab", () => {
  it("is read on every request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("titles the tab Server in both languages, then the panel's name", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } });
    expect(await generateMetadata()).toEqual({ title: { absolute: "Server - Studio Rossi" } });
    mockLocale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Server - Studio Rossi" } });
  });

  it("has a word for every status and every mode the contracts allow, in both languages", () => {
    for (const [, m] of LOCALES) {
      expect(Object.keys(m.admin.hosts.statuses).sort()).toEqual([...HOST_STATUSES].sort());
      expect(Object.keys(m.admin.hosts.modes).sort()).toEqual([...HOSTING_MODES].sort());
      expect(m.admin.hosts.unknown).not.toBe("");
    }
    expect(en.admin.hosts.unknown).not.toBe(itMsgs.admin.hosts.unknown);
  });

  it("has no raw colour, no card and no hand-made heading in its source", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/app/admin/hosts/page.tsx"), "utf-8");
    expect(src).not.toMatch(/\b(?:text|bg|border)-(?:blue|emerald|purple|amber|green|red)-\d/);
    expect(src).not.toContain("@/components/ui/card");
    expect(src).not.toContain("<h1");
    expect(src).not.toContain("lucide-react");
  });
});
