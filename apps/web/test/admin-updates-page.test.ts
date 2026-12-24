// The Updates page (/admin/updates) in Catalog + Drawer layout (DESIGN.md, "Catalog and drawer"):
// a page header, a 4-card summary strip, and one CatalogSection with 4 rows (Panel, System components,
// Hosted sites, OS packages) whose Drawers hold the logs and detailed tables.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OsPackagesDtoSchema,
  PANEL_CHECK_STATES,
  PANEL_CONTAINERS,
  UpdatesDtoSchema,
  type OsPackagesDto,
  type UpdatesDto,
} from "@hosting-panel/contracts";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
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
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/updates",
}));
// Drawers render in a Radix Portal only when open; render children inline to inspect drawer tables and alerts.
vi.mock("@/components/ui/drawer", () => ({
  Drawer: ({ title, children }: { title?: ReactNode; children?: ReactNode }) =>
    createElement("div", { "data-drawer": typeof title === "string" ? title : "" }, children),
}));

import AdminUpdatesPage, { dynamic, generateMetadata } from "@/app/admin/updates/page";

const LOCALES = [
  ["en", en],
  ["it", itMsgs],
] as const;
type Msgs = typeof en;

const T = "2026-11-14T10:00:00Z";
const updates = (over: Partial<UpdatesDto["panel"]> = {}, rest: Partial<UpdatesDto> = {}): UpdatesDto =>
  UpdatesDtoSchema.parse({
    panel: { installedVersion: "1.4.0", check: { state: "newer", latestVersion: "1.5.0", checkedAt: T }, running: null, last: null, ...over },
    components: PANEL_CONTAINERS.map((component) => ({
      component,
      expected: component === "phpmyadmin" ? false : true,
      imageCurrent: component === "sftp" ? false : component === "mail_relay" ? null : true,
      runningOperationId: null,
    })),
    sites: [
      { siteId: "s1", siteName: "wp-a.example.test", organizationName: "Acme", phpVersion: "8.3", stopped: false },
      { siteId: "s2", siteName: "wp-b.example.test", organizationName: null, phpVersion: "8.4", stopped: true },
    ],
    sitesTotal: 2,
    ...rest,
  });

const pkgs = (over: Partial<OsPackagesDto> = {}): OsPackagesDto =>
  OsPackagesDtoSchema.parse({
    listsReadAt: T,
    rebootRequired: false,
    canUpgrade: true,
    running: null,
    packages: [
      { name: "openssl", installedVersion: "3.0.1", newVersion: "3.0.2", origin: "security" },
      { name: "curl", installedVersion: "8.5.0", newVersion: "8.5.1", origin: "distribution" },
      { name: "thirdexample", installedVersion: "1.0", newVersion: "1.1", origin: "other" },
    ],
    ...over,
  });

const serve = (u: UpdatesDto | null, p: OsPackagesDto | null) =>
  fetchUpstream.mockImplementation(async (path: string) => {
    const data = path === "v1/admin/updates" ? u : path === "v1/admin/os-packages" ? p : null;
    return data ? { ok: true, status: 200, data: { data } } : { ok: false, status: 503, error: { error: { code: "HOST_AGENT_UNAVAILABLE" } } };
  });

const markup = (child: ReactNode, m: Msgs) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const page = async (u: UpdatesDto | null, p: OsPackagesDto | null, m: Msgs = en) => {
  serve(u, p);
  mockLocale.current = m === en ? "en" : "it";
  return markup(await AdminUpdatesPage(), m);
};

const header = (out: string) => /<header[\s\S]*?<\/header>/.exec(out)![0];
const rowsOf = (chunk: string) => [...chunk.matchAll(/<tr(?:[^>"]|"[^"]*")*>([\s\S]*?)<\/tr>/g)].map((r) => r[1]!);
const cellsOf = (row: string) =>
  [...row.matchAll(/<(td|th)((?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/\1>/g)].map((c) => ({
    classes: (/class="([^"]*)"/.exec(c[2]!)?.[1] ?? "").split(/\s+/).filter(Boolean),
    text: c[3]!.replace(/<[^>]+>/g, ""),
  }));
const visibility = (cells: ReturnType<typeof cellsOf>) =>
  cells.map((c) => c.classes.filter((k) => k === "hidden" || k.endsWith(":table-cell")).join(" "));

beforeEach(() => {
  fetchUpstream.mockReset();
  mockLocale.current = "en";
});

describe("the Updates page in Catalog + Drawer layout", () => {
  it("opens with one page header and renders the 4 catalog rows in both languages", async () => {
    for (const [, m] of LOCALES) {
      const out = await page(updates(), pkgs(), m);
      const c = m.admin.catalog.updates;
      expect(out.match(/<h1/g)).toHaveLength(1);
      expect(classesOf(out, "h1")).toContain("text-title");
      expect(header(out)).toContain(`>${m.admin.updates.title}</h1>`);
      expect(header(out)).toContain(m.admin.updates.subtitle);
      expect(out).not.toContain("text-2xl");
      expect(out).toContain(c.sectionTitle);
      expect(out).toContain(c.panelRowTitle);
      expect(out).toContain(c.componentsRowTitle);
      expect(out).toContain(c.sitesRowTitle);
      expect(out).toContain(c.osRowTitle);
      expect(out).toContain("1.4.0");
      expect(out).toContain("1.5.0");
    }
  });

  it("titles the tab Updates in both languages, then the panel's name", async () => {
    fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } });
    expect(await generateMetadata()).toEqual({ title: { absolute: "Updates - Studio Rossi" } });
    mockLocale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Aggiornamenti - Studio Rossi" } });
    expect(dynamic).toBe("force-dynamic");
  });

  it("only calls the panel up to date after a successful comparison and shows the last check", async () => {
    for (const [, m] of LOCALES) {
      const c = m.admin.catalog.updates;
      for (const state of PANEL_CHECK_STATES) {
        const checkedAt = state === "never_checked" ? null : T;
        const latestVersion = state === "newer" ? "0.29.0" : state === "up_to_date" ? "0.28.0" : null;
        const out = await page(updates({ installedVersion: "0.28.0", check: { state, latestVersion, checkedAt } }), pkgs(), m);
        const row = out.slice(out.indexOf(c.panelRowTitle), out.indexOf(c.componentsRowTitle));
        expect(row.includes(`>${c.panelUpToDate}</span>`), state).toBe(state === "up_to_date");
        expect(row.includes(m.admin.updates.panel.factChecked), state).toBe(!!checkedAt);
        if (state === "no_release") expect(row).toContain("GitHub");
        if (state === "newer") expect(row).toContain("0.29.0");
      }
    }
  });

  it("offers Update only when a newer release is found or one runs, and disables Check while running", async () => {
    const t = en.admin.updates;
    for (const state of PANEL_CHECK_STATES) {
      const out = await page(updates({ check: { state, latestVersion: state === "never_checked" ? null : "1.5.0", checkedAt: state === "never_checked" ? null : T } }), pkgs());
      expect(out.includes(`>${t.panel.update}</button>`), state).toBe(state === "newer");
      expect(out).toContain(`>${t.panel.check}</button>`);
    }
    const running = await page(updates({ running: { operationId: "op7" } }), pkgs());
    expect(running).toContain(t.panel.running);
    expect(running).toMatch(new RegExp(`disabled=""[^>]*>(?:<svg[\\s\\S]*?</svg>)?${t.panel.check}</button>`));
    expect(running).toMatch(new RegExp(`disabled=""[^>]*>(?:<svg[\\s\\S]*?</svg>)?${t.panel.update}</button>`));
  });

  it("says a word, not an em-dash, when version is unknown", async () => {
    for (const [, m] of LOCALES) {
      const out = await page(updates({ installedVersion: null, check: { state: "never_checked", latestVersion: null, checkedAt: null } }), pkgs(), m);
      expect(out).toContain(m.admin.updates.panel.noValue);
      expect(out).not.toContain("—");
    }
  });

  it("shows responsive columns in the sites and packages drawer tables", async () => {
    const out = await page(updates(), pkgs({ rebootRequired: true }));
    expect(out).toContain("wp-a.example.test");
    expect(out).toContain("openssl");
    expect(out).toContain("thirdexample");
    expect(out).toContain(en.admin.updates.packages.reboot);
    expect(out).toContain(en.admin.updates.packages.otherTitle);
    const tables = [...out.matchAll(/<table[\s\S]*?<\/table>/g)].map((m) => m[0]);
    expect(tables.length).toBeGreaterThanOrEqual(3);
    // Sites table hides Owner at sm and PHP at md
    const sitesTable = tables.find((tbl) => tbl.includes("wp-a.example.test"))!;
    expect(visibility(cellsOf(rowsOf(sitesTable)[0]!))).toEqual(["", "hidden sm:table-cell", "hidden md:table-cell", "", ""]);
    // Packages table hides Installed at sm
    const pkgTable = tables.find((tbl) => tbl.includes("openssl"))!;
    expect(visibility(cellsOf(rowsOf(pkgTable)[0]!))).toEqual(["", "hidden sm:table-cell", ""]);
  });

  it("shows a destructive alert when updates cannot be read, while keeping OS packages readable", async () => {
    const out = await page(null, pkgs());
    expect(out).toContain(en.admin.updates.loadFailed);
    expect(out).toContain(en.admin.updates.packages.title);
    expect(out).toContain("openssl");

    const bothFailed = await page(null, null);
    expect(bothFailed).toContain(en.admin.updates.loadFailed);
    expect(bothFailed).toContain(en.admin.updates.packages.unreadable);
  });
});
