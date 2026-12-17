// The Server list (/admin/hosts) after the restyle of the Server and Updates pages: a page header, one row of facts, one
// panel with the table; the server's name is the link to its page, its status and mode are words and not codes, and the
// phone keeps the name and the status. The failed read and the empty list are in admin-failed-read-is-not-none.test.ts.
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
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  ...over,
});
const serve = (hosts: unknown[]) =>
  fetchUpstream.mockImplementation(async (p: string) =>
    p === "v1/hosts" ? { ok: true, status: 200, data: { data: hosts } } : { ok: false, status: 404, data: null, error: null },
  );
const page = async (m: typeof en = en) => {
  mockLocale.current = m === en ? "en" : "it";
  const el = (await AdminHostsPage()) as ReactElement;
  return unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: el })));
};

/** The first section (registered servers panel). */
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

  it("puts the facts and the table in one panel, followed by the node pools and node enrollments panels", async () => {
    serve([host("host_1")]);
    const out = await page();
    expect(out.match(/<section/g)).toHaveLength(3);
    expect(out).toContain(`>${en.admin.hosts.listTitle}</h2>`);
    expect(out).toContain(en.admin.hosts.listHint);
    expect(out).toContain(`>${en.admin.hosts.pools.title}</h2>`);
    expect(out).toContain(en.admin.hosts.pools.createPool);
    expect(out).toContain(`>${en.admin.hosts.enrollments.title}</h2>`);
    expect(out).toContain(en.admin.hosts.enrollments.addNode);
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

describe("the server list's table", () => {
  it("links the server's name to its page, and has no detail column", async () => {
    serve([host("host_1"), host("host_2")]);
    for (const [, m] of LOCALES) {
      const t = m.admin.hosts;
      const out = hostsSection(await page(m));
      const { head, rows } = table(out);
      expect(head.map((h) => h.text)).toEqual([
        t.colHost,
        t.colIp,
        t.colStatus,
        t.colFaultDomain,
        t.colRoles,
        t.colTransport,
        t.colWireguardIp,
        t.colMode,
        t.colHardware,
        t.colSecurity,
      ]);
      expect(out).not.toContain(`>${t.colActions}<`);
      expect(out).not.toMatch(/Details|Dettaglio/);
      expect(out).not.toContain("<button");
      expect(out).not.toContain("lucide-arrow-right");
      expect(rows).toHaveLength(2);
      for (const [i, id] of ["host_1", "host_2"].entries()) {
        const name = rows[i]![0]!.html;
        expect(name).toMatch(new RegExp(`<a [^>]*href="/admin/hosts/${id}"[^>]*>Host ${id}</a>`));
        expect(name).toContain(`${id}.example.test`);
        expect(rows[i]).toHaveLength(head.length);
      }
    }
  });

  it("gives the name link the focus ring and no outline-none", async () => {
    serve([host("host_1")]);
    const link = /<a [^>]*href="\/admin\/hosts\/host_1"[^>]*>/.exec(await page())![0];
    const classes = classesOf(link, "a");
    for (const token of ["font-medium", "text-foreground", "hover:underline", "focus-visible:outline-2", "focus-visible:outline-ring"]) expect(classes, token).toContain(token);
    expect(classes).not.toContain("outline-none");
  });

  it("says each status in words, in the tone of its meaning, and never the code", async () => {
    serve(HOST_STATUSES.map((status) => host(`h_${status}`, { status })));
    for (const [, m] of LOCALES) {
      const { rows } = table(await page(m));
      expect(rows).toHaveLength(HOST_STATUSES.length);
      for (const [i, status] of HOST_STATUSES.entries()) {
        const cell = rows[i]![2]!;
        expect(cell.html, status).toContain(`data-tone="${HOST_STATUS_TONE[status]}"`);
        expect(cell.text, status).toBe(m.admin.hosts.statuses[status]);
        expect(cell.text, status).not.toBe(status);
      }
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
      const cell = table(out).rows[0]![2]!;
      expect(cell.html).toContain('data-tone="idle"');
      expect(cell.text).toBe(m.admin.hosts.unknown);
      expect(out).not.toContain("quarantined");
    }
  });

  it("says the mode as a tag in words: a kind, not a status", async () => {
    serve(HOSTING_MODES.map((hostingMode) => host(`h_${hostingMode}`, { hostingMode })));
    for (const [, m] of LOCALES) {
      const { rows } = table(hostsSection(await page(m)));
      for (const [i, mode] of HOSTING_MODES.entries()) {
        const cell = rows[i]![7]!;
        expect(cell.text, mode).toBe(m.admin.hosts.modes[mode]);
        expect(cell.text, mode).not.toBe(mode);
        expect(cell.html, mode).not.toContain("data-tone");
        expect(cell.html, mode).toContain("border-border");
        expect(cell.html, mode).not.toMatch(/-(?:blue|emerald|purple|amber)-/);
      }
    }
    serve([host("host_x", { hostingMode: "hybrid" })]);
    const out = hostsSection(await page());
    expect(table(out).rows[0]![7]!.text).toBe(en.admin.hosts.unknown);
    expect(out).not.toContain("hybrid");
  });

  it("says the security review as a pill: verified is ok, pending is warn, with the words of before", async () => {
    serve([host("host_1"), host("host_2", { securityReviewed: false })]);
    for (const [, m] of LOCALES) {
      const { rows } = table(hostsSection(await page(m)));
      expect(rows[0]![9]!.html).toContain('data-tone="ok"');
      expect(rows[0]![9]!.text).toBe(m.admin.hosts.reviewed);
      expect(rows[1]![9]!.html).toContain('data-tone="warn"');
      expect(rows[1]![9]!.text).toBe(m.admin.hosts.pending);
    }
  });

  it("shows hardware as vCPUs, GB of RAM and GB of storage", async () => {
    serve([host("host_1", { totalCpuMilli: 6000, totalMemoryBytes: "17179869184", totalStorageBytes: "107374182400" })]);
    const cell = table(hostsSection(await page())).rows[0]![8]!;
    expect(cell.text).toBe("6 vCPU16.0 GB RAM100 GB storage");
  });

  it("keeps the name and the status on a phone: the other columns hide on both the head and the cells", async () => {
    serve([host("host_1"), host("host_2")]);
    const { head, rows } = table(hostsSection(await page()));
    const hides = [
      "",
      "hidden sm:table-cell",
      "",
      "hidden md:table-cell",
      "hidden md:table-cell",
      "hidden sm:table-cell",
      "hidden lg:table-cell",
      "hidden lg:table-cell",
      "hidden md:table-cell",
      "hidden xl:table-cell",
    ];
    for (const [i, hide] of hides.entries()) {
      const want = hide === "" ? [] : hide.split(" ");
      for (const cell of [head[i]!, ...rows.map((r) => r[i]!)]) {
        if (hide === "") expect(cell.classes.filter((c) => c === "hidden" || c.endsWith(":table-cell")), `column ${i}`).toEqual([]);
        else for (const token of want) expect(cell.classes, `column ${i}`).toContain(token);
      }
    }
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
