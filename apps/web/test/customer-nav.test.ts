import fs from "node:fs";
import path from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BRANDING, type AppStackSummaryDto, type OrganizationDetailDto, type SiteDetailDto, type SiteSummaryDto } from "@hosting-panel/contracts";

const nav = vi.hoisted(() => ({ pathname: "/apps", params: {} as Record<string, string> }));
const mockData = vi.hoisted(() => ({ getCustomerContext: vi.fn(), getSites: vi.fn(), getSite: vi.fn() }));
const fetchUpstream = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  accessToken: "tok",
  csrfToken: "csrf",
  activeConsole: "customer",
  user: { name: "Someone", isServerAdmin: false, mustChangePassword: false },
}));

vi.mock("@/app/(customer)/sites/data", () => mockData);
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => session }));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => nav.params,
  usePathname: () => nav.pathname,
}));
// The menu's items render only when it is open: render them inline to read the switcher.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement: h, Fragment } = await import("react");
  const pass = ({ children }: { children?: ReactNode }) => h(Fragment, null, children);
  return {
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h("div", { "data-menu": "" }, children),
    DropdownMenuItem: pass,
    DropdownMenuLabel: pass,
    DropdownMenuSeparator: () => null,
    DropdownMenuRadioGroup: pass,
    DropdownMenuRadioItem: pass,
  };
});

import { format } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import AccountPage from "@/app/(customer)/account/page";
import AccountNotificationsPage from "@/app/(customer)/account/notifications/page";
import CustomerGroupLayout from "@/app/(customer)/layout";
import SitesLayout from "@/app/(customer)/sites/layout";
import SiteLayout from "@/app/(customer)/sites/[siteId]/layout";
import { CustomerLayout } from "@/app/(customer)/sites/customer-layout";
import { CustomerSwitcher } from "@/components/customer/account-switcher";
import { CustomerSidebarNav } from "@/components/customer/customer-sidebar";
import { unknownSiteNav } from "@/components/customer/site-nav";
import { appEntries, appHref, appKindLabel, appLinks, type AppLink } from "@/components/app-stacks/app-stack-view";
import { getSiteAddresses, optional, siteLimitOf } from "@/lib/customer-reads";

const NOW = "2026-11-22T10:00:00.000Z";
const ORG = "org_a1";
const STACKS = `v1/organizations/${ORG}/app-stacks?limit=100`;
const context = (over: Record<string, unknown> = {}) => ({
  session: { csrfToken: "csrf", user: { name: "Someone" } },
  orgId: ORG,
  loadError: false,
  capabilities: { applicationStacksAvailable: true },
  support: null,
  ...over,
});
const site = (id: string, name: string, siteType: "wordpress" | null = "wordpress") =>
  ({ id, organizationId: ORG, hostAllocationId: "al_1", name, slug: id, status: "ready", phpVersion: "8.3", siteType, createdAt: NOW, updatedAt: NOW }) as SiteSummaryDto;
const stack = (id: string, name: string) =>
  ({
    id,
    name,
    status: "running",
    templateId: "atpl_notes",
    templateName: "Notes",
    templateVersionNumber: 2,
    componentCount: 2,
    unhealthyCount: 0,
    primaryHostname: null,
    updatedAt: NOW,
  }) as AppStackSummaryDto;

const html = (node: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: node })).replace(/&#x27;/g, "'");
const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
const fail = (status: number, code: string) => ({ ok: false, status, error: { error: { code } } });
const answer = (byPath: Record<string, unknown>) =>
  fetchUpstream.mockImplementation(async (path: string) => byPath[path] ?? fail(404, "NOT_FOUND"));
const reads = () => fetchUpstream.mock.calls.map(([p]) => String(p));
const anchor = (h: string, href: string) => h.match(new RegExp(`<a[^>]*href="${href.replace(/[/?]/g, "\\$&")}"[^>]*>`))?.[0];
// The menus in the markup of the part rendered: the switcher's alone, or the whole frame's (switcher, footer's three).
const menus = (h: string) => h.split("data-menu").slice(1);
// The first link to the list of applications: the sidebar's row ("Your applications", or the way back from inside an
// application), with its opening tag and its text without the tags.
const entry = (h: string) => {
  const hit = h.match(/<a[^>]*href="\/apps"[^>]*>.*?<\/a>/)?.[0];
  return hit ? { tag: hit.match(/^<a[^>]*>/)![0], text: hit.replace(/<[^>]*>/g, "") } : null;
};
// What the old logo pinned, as two facts. The switcher's mark is hidden from assistive technology and is not inside a link; the
// way to the list is the first link to /apps (a whole page has both, the switcher alone has the first).
const expectMark = (h: string, mark = "HP") => {
  const markup = new RegExp(`<span aria-hidden="true"[^>]*>${mark}</span>`);
  expect(h).toMatch(markup);
  expect(h.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, "")).toMatch(markup);
};
const expectHome = (h: string, mark = "HP") => {
  expect(entry(h)?.text).toBe(en.shell.yourSites);
  expectMark(h, mark);
};
const switcher = (apps: readonly AppLink[] = [], customerName: string | null = null) =>
  html(createElement(CustomerSwitcher, { customerName, apps, support: null, csrfToken: "csrf" }));
const sidebar = () => html(createElement(CustomerSidebarNav, { apps: [], siteNav: {}, unknownSite: unknownSiteNav(null) }));
// The part of the frame that is the sidebar's foot, and what comes before the page: the notice row.
const footerOf = (h: string) => h.slice(h.indexOf('<div class="border-t p-3'), h.indexOf("</aside>"));
/** The `nav` of the markup that is named `name`, up to its end. */
const inNav = (h: string, name: string) => {
  const from = h.indexOf(`<nav aria-label="${name}"`);
  return h.slice(from, h.indexOf("</nav>", from));
};
/** A page of the group in the shared layout, as the router puts it: the page's content is the layout's children. */
const inGroup = async (page: Promise<ReactNode>) => CustomerGroupLayout({ children: await page });
const beforeMain = (h: string) => h.slice(0, h.indexOf("<main"));
const inMain = (h: string) => h.slice(h.indexOf("<main"));

beforeEach(() => {
  vi.clearAllMocks();
  nav.pathname = "/apps";
  nav.params = {};
  mockData.getSites.mockResolvedValue([site("s1", "Blog")]);
  mockData.getCustomerContext.mockResolvedValue(context());
  answer({ [STACKS]: ok([stack("k1", "Notes board")]) });
});

describe("app-stack-view helpers", () => {
  it("appEntries: by name whatever the case or accent, a site before a stack on a tie, then by id, in both languages", () => {
    const sites = [site("s2", "beta"), site("s1", "Alpha"), site("s0", "alpha"), site("s3", "Zeta")];
    const stacks = [stack("k1", "alpha"), stack("k0", "Beta"), stack("k2", "Émile")];
    for (const locale of ["en", "it"] as const) {
      expect(appEntries(sites, stacks, locale).map((e) => `${e.kind}:${e.id}`), locale).toEqual([
        "site:s0",
        "site:s1",
        "stack:k1",
        "site:s2",
        "stack:k0",
        "stack:k2",
        "site:s3",
      ]);
    }
    expect(appEntries([], [], "en")).toEqual([]);
  });

  it("appHref names each kind's page and encodes the id", () => {
    expect(appHref("site", "s1")).toBe("/sites/s1");
    expect(appHref("stack", "k1")).toBe("/apps/k1");
    expect(appHref("site", "a/b")).toBe("/sites/a%2Fb");
    expect(appHref("stack", "a/b?c")).toBe("/apps/a%2Fb%3Fc");
  });

  it("appKindLabel: WordPress for a WordPress site, nothing for a site of no known type, the catalog name for a stack", () => {
    const [wp, other, notes] = appEntries([site("s1", "a"), site("s2", "b", null)], [stack("k1", "c")], "en");
    expect(appKindLabel(en, wp!)).toBe(en.apps.list.wordpress);
    expect(appKindLabel(itMsgs, wp!)).toBe(itMsgs.apps.list.wordpress);
    expect(appKindLabel(en, other!)).toBeNull();
    expect(appKindLabel(en, notes!)).toBe("Notes");
    expect(appLinks(en, [wp!, other!, notes!])).toEqual([
      { kind: "site", id: "s1", name: "a", label: "WordPress" },
      { kind: "site", id: "s2", name: "b", label: null },
      { kind: "stack", id: "k1", name: "c", label: "Notes" },
    ]);
  });
});

describe("customer reads", () => {
  it("getSiteAddresses maps a site to its main address, leaves out a site without one, and gives {} when the read fails", async () => {
    answer({
      [`v1/organizations/${ORG}/managed-sites?limit=100`]: ok([
        { ...site("s1", "Blog"), primaryDomain: "blog.example.test" },
        { ...site("s2", "Shop"), primaryDomain: null },
        { ...site("s3", "Docs"), primaryDomain: "docs.example.test" },
      ]),
    });
    expect(await getSiteAddresses(ORG)).toEqual({ s1: "blog.example.test", s3: "docs.example.test" });
    expect(reads()).toEqual([`v1/organizations/${ORG}/managed-sites?limit=100`]);

    answer({ [`v1/organizations/${ORG}/managed-sites?limit=100`]: fail(500, "INTERNAL") });
    expect(await getSiteAddresses(ORG)).toEqual({});
    answer({});
    expect(await getSiteAddresses(ORG)).toEqual({});
  });

  it("optional and siteLimitOf keep the create form's rules", async () => {
    expect(await optional(Promise.resolve(1))).toBe(1);
    expect(await optional(Promise.reject(new Error("down")))).toBeNull();
    const redirected = Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login" });
    await expect(optional(Promise.reject(redirected))).rejects.toBe(redirected);
    expect(siteLimitOf(null)).toBeNull();
    expect(siteLimitOf({ maxSites: null, siteCount: 2 } as OrganizationDetailDto)).toBeNull();
    expect(siteLimitOf({ maxSites: 5, siteCount: 2 } as OrganizationDetailDto)).toEqual({ used: 2, max: 5 });
  });
});

describe("customer shell", () => {
  it("the way to the list is the first /apps link, and the switcher's mark is a mark, not a link; the entry is there even with no application", () => {
    const h = sidebar();
    expect(entry(h)?.text).toBe(en.shell.yourSites);
    expect(h).not.toContain('href="/sites');
    const s = switcher();
    expectMark(s);
    expect(s).toContain(`aria-label="${en.shell.switchSite}: ${DEFAULT_BRANDING.name}"`);
  });

  it("marks the entry on the list pages, and on the pages of an application it is the way back and is not current", () => {
    for (const p of ["/apps", "/apps/new", "/sites/new"]) {
      nav.pathname = p;
      expect(entry(sidebar())?.tag, p).toContain('aria-current="page"');
    }
    for (const [p, params] of [
      ["/sites/s1", { siteId: "s1" }],
      ["/apps/k1", { stackId: "k1" }],
    ] as const) {
      nav.pathname = p;
      nav.params = { ...params };
      const back = entry(sidebar());
      expect(back?.text, p).toBe(en.shell.yourSites);
      expect(back?.tag, p).not.toContain("aria-current");
    }
    nav.pathname = "/account";
    nav.params = {};
    expect(entry(sidebar())?.tag).not.toContain("aria-current");
  });

  it("the switcher lists both kinds with their kind word and ends with «New application» → /apps/new", () => {
    const apps: AppLink[] = [
      { kind: "site", id: "s1", name: "Blog", label: "WordPress" },
      { kind: "stack", id: "k1", name: "Notes board", label: "Notes" },
      { kind: "site", id: "s2", name: "Legacy", label: null },
    ];
    const h = switcher(apps);
    expect(h).toContain(`aria-label="${en.shell.switchSite}: ${DEFAULT_BRANDING.name}"`);
    expect(h).toContain(format(en.shell.switcher.countMany, { count: 3 }));
    const menu = menus(h)[0]!;
    expect(menu).toMatch(/href="\/sites\/s1"[^>]*><span[^>]*>Blog<\/span><span[^>]*>WordPress<\/span><\/a>/);
    expect(menu).toMatch(/href="\/apps\/k1"[^>]*><span[^>]*>Notes board<\/span><span[^>]*>Notes<\/span><\/a>/);
    expect(menu).toMatch(/href="\/sites\/s2"[^>]*><span[^>]*>Legacy<\/span><\/a>/);
    expect(menu).not.toContain('aria-current="page"');
    const links = [...menu.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(links).toEqual(["/sites/s1", "/apps/k1", "/sites/s2", "/apps/new"]);
    expect(menu).toMatch(new RegExp(`href="/apps/new"[^>]*>(<svg.*?</svg>)?${en.shell.newSite}</a>`));
  });

  it("names the customer, not the application, and marks the current site and the current stack", () => {
    const apps: AppLink[] = [
      { kind: "site", id: "x1", name: "Blog", label: "WordPress" },
      { kind: "stack", id: "x1", name: "Notes board", label: "Notes" },
    ];
    nav.params = { siteId: "x1" };
    let h = switcher(apps, "Example Furniture");
    expect(h).toContain(`aria-label="${en.shell.switchSite}: Example Furniture"`);
    expect(anchor(h, "/sites/x1")).toContain('aria-current="page"');
    expect(anchor(h, "/apps/x1")).not.toContain("aria-current");

    nav.params = { stackId: "x1" };
    h = switcher(apps, "Example Furniture");
    expect(h).toContain(`aria-label="${en.shell.switchSite}: Example Furniture"`);
    expect(anchor(h, "/apps/x1")).toContain('aria-current="page"');
    expect(anchor(h, "/sites/x1")).not.toContain("aria-current");
  });

  it("shows the switcher with «No applications» when there is none: its only link is «New application»", () => {
    const h = switcher([]);
    expect(h).toContain(en.shell.switchSite);
    expect(h).toContain(en.shell.switcher.countNone);
    expect(menus(h)).toHaveLength(1);
    expect([...menus(h)[0]!.matchAll(/href="([^"]+)"/g)].map((x) => x[1])).toEqual(["/apps/new"]);
  });
});

describe("customer layout", () => {
  const child = createElement("p", null, "child");

  it("with the flag on reads the stacks once and lists both kinds", async () => {
    const h = html(await CustomerLayout({ children: child }));
    expect(reads()).toEqual([STACKS]);
    expect(mockData.getSites).toHaveBeenCalledWith(ORG);
    expect(anchor(h, "/sites/s1")).toBeDefined();
    expect(anchor(h, "/apps/k1")).toBeDefined();
    expect(h).toContain("<p>child</p>");
  });

  it("with the flag off or in a support visit reads no stack and lists the sites only", async () => {
    for (const over of [{ capabilities: {} }, { capabilities: null }, { capabilities: { applicationStacksAvailable: "true" } }, { support: { organizationId: ORG, organizationName: "Customer A", expiresAt: NOW } }]) {
      fetchUpstream.mockClear();
      mockData.getCustomerContext.mockResolvedValue(context(over));
      const h = html(await CustomerLayout({ children: child }));
      expect(reads(), JSON.stringify(over)).toEqual([]);
      expect(anchor(h, "/sites/s1"), JSON.stringify(over)).toBeDefined();
      expect(h).not.toMatch(/href="\/apps\/k/);
      expect(h).toContain("<p>child</p>");
    }
  });

  it("a failed read of either kind leaves that kind out and still renders the page", async () => {
    answer({ [STACKS]: fail(500, "INTERNAL") });
    let h = html(await CustomerLayout({ children: child }));
    expect(anchor(h, "/sites/s1")).toBeDefined();
    expect(h).not.toMatch(/href="\/apps\/k/);
    expect(h).toContain("<p>child</p>");
    expect(h).not.toContain(en.shell.loadErrorTitle);

    answer({ [STACKS]: ok([stack("k1", "Notes board")]) });
    mockData.getSites.mockResolvedValue(null);
    h = html(await CustomerLayout({ children: child }));
    expect(anchor(h, "/apps/k1")).toBeDefined();
    expect(h).not.toContain('href="/sites/');
    expect(h).toContain("<p>child</p>");
    expect(h).not.toContain(en.shell.loadErrorTitle);
  });

  it("who-am-I failing keeps the frame, shows the load error in the main, and reads nothing more", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null, loadError: true, capabilities: null }));
    const h = html(await CustomerLayout({ children: child }));
    expect(h).toContain("<aside");
    expect(inMain(h)).toContain(en.shell.loadErrorTitle);
    expect(inMain(h).match(/<h1/g)).toHaveLength(1);
    expect(beforeMain(h)).not.toContain(en.shell.loadErrorTitle);
    expect(h).not.toContain("<p>child</p>");
    expectHome(h);
    expect(h).toContain(`aria-label="${en.shell.switchSite}: ${DEFAULT_BRANDING.name}"`);
    expect(mockData.getSites).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();

    // A page that answers for a failed read itself (the account pages) gets to render.
    const own = html(await CustomerLayout({ children: child, pageHandlesLoadError: true }));
    expect(own).toContain("<p>child</p>");
    expect(own).not.toContain(en.shell.loadErrorTitle);
    expect(own.match(/<main/g)).toHaveLength(1);
    expect(mockData.getSites).not.toHaveBeenCalled();
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("is the shared frame: one main that holds the page, the sidebar with the customer's switcher, the breadcrumb and the footer", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgName: "Example Furniture" }));
    const h = html(await CustomerLayout({ children: child }));
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).toMatch(/<main id="main"[^>]*>.*<p>child<\/p>.*<\/main>/s);
    expect(h).toContain("<aside");
    expect(h).toContain(`aria-label="${en.shell.switchSite}: Example Furniture"`);
    expect(h).toContain(format(en.shell.switcher.countMany, { count: 2 }));
    expect(h).toContain(`<nav aria-label="${en.shell.breadcrumb}"`);
    expect(h).toContain(`<nav aria-label="${en.shell.navigation}"`);
    const footer = footerOf(h);
    expect(footer).toContain(`aria-label="${en.shell.accountMenu}: Someone"`);
    expect(footer).toContain(">Example Furniture</span>");
    expect(footer).toContain('href="/account/notifications"');
    expect(footer).not.toContain(en.shell.roleAdmin);
    expect(beforeMain(h)).not.toContain("role=\"status\"");
    expect(reads()).toEqual([STACKS]);
    expect(mockData.getSites).toHaveBeenCalledWith(ORG);
    expect(inNav(h, en.shell.breadcrumb)).toContain(en.shell.yourSites);
    expect(inNav(h, en.shell.navigation)).toContain(en.shell.yourSites);
  });

  it("a support visit: the banner is before the main and not in it, the switcher names the visited customer, the footer is the administrator's", async () => {
    mockData.getCustomerContext.mockResolvedValue(
      context({ orgName: "Visited Co", support: { organizationId: ORG, organizationName: "Visited Co", expiresAt: NOW } }),
    );
    const h = html(await CustomerLayout({ children: child }));
    const banner = "Support view: you are seeing the applications of Visited Co until";
    expect(beforeMain(h)).toContain(banner);
    expect(inMain(h)).not.toContain(banner);
    expect(beforeMain(h)).toContain(`>${en.shell.support.leave}<`);
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).toContain(`aria-label="${en.shell.switchSite}: Visited Co"`);
    expect(menus(h)[0]).toContain(en.shell.switcher.endVisit);
    const footer = footerOf(h);
    expect(footer).toContain(en.shell.roleAdmin);
    expect(footer).not.toContain("/account/notifications");
    expect(h, "the sidebar leaves it out too: it would take the administrator out of the visit").not.toContain('href="/account/notifications"');
    expect(h).toContain('href="/account"');
    // The list is the customer's, not the administrator's own: the crumb and the sidebar's row both say so.
    expect(inNav(h, en.shell.breadcrumb)).toContain(">Applications<");
    expect(inNav(h, en.shell.navigation)).toContain(">Applications<");
    expect(inNav(h, en.shell.breadcrumb)).not.toContain(en.shell.yourSites);
    expect(inNav(h, en.shell.navigation)).not.toContain(en.shell.yourSites);
    expect(reads(), "a visit reads no stack").toEqual([]);
  });

  it("puts the search trigger in the top bar after the breadcrumb and the actions, and not in the sidebar", async () => {
    const h = html(await CustomerLayout({ children: child }));
    const at = h.indexOf("aria-keyshortcuts=");
    expect(h.match(/aria-keyshortcuts=/g)).toHaveLength(1);
    const header = [h.indexOf("<header"), h.indexOf("</header>")];
    const aside = [h.indexOf("<aside"), h.indexOf("</aside>")];
    expect(at).toBeGreaterThan(header[0]!);
    expect(at).toBeLessThan(header[1]!);
    expect(at > aside[0]! && at < aside[1]!).toBe(false);
    expect(at).toBeGreaterThan(h.indexOf('<nav aria-label="Breadcrumb"'));
    expect(at).toBeGreaterThan(h.indexOf('data-slot="top-bar-actions"'));
    // The compact trigger: its name is the label, and the placeholder shows from sm up.
    expect(h).toContain(`aria-label="${en.shell.search.label}"`);
    expect(h).toContain("sm:w-70");
  });

  it("the shared layout is the one frame of the apps, the sites and the account pages, and the sites layout adds only its guards", async () => {
    const one = html(await CustomerLayout({ children: child }));
    mockData.getCustomerContext.mockClear();
    expect(html(await SitesLayout({ children: child }))).toBe(html(child));
    expect(mockData.getCustomerContext).toHaveBeenCalled();
    mockData.getCustomerContext.mockClear();
    expect(html(await CustomerGroupLayout({ children: await SitesLayout({ children: child }) }))).toBe(one);
    expect(mockData.getCustomerContext).toHaveBeenCalled();
    mockData.getCustomerContext.mockRejectedValue(new Error("REDIRECT /login"));
    await expect(SitesLayout({ children: child })).rejects.toThrow("REDIRECT /login");
    await expect(CustomerGroupLayout({ children: child })).rejects.toThrow("REDIRECT /login");
  });

  it("the shared layout leaves a failed read of who the person is to the page, which answers for it", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null, loadError: true, capabilities: null }));
    const h = html(await CustomerGroupLayout({ children: child }));
    expect(h).toContain("<aside");
    expect(h).toContain("<p>child</p>");
    expect(h).not.toContain(en.shell.loadErrorTitle);
    expect(h.match(/<main/g)).toHaveLength(1);
  });
});

describe("the sites layout", () => {
  const child = createElement("p", null, "child");

  it("only awaits the customer guards: it returns the page, with no sidebar, no top bar, no main and no read of its own", async () => {
    expect(html(await SitesLayout({ children: child }))).toBe("<p>child</p>");
    expect(mockData.getCustomerContext).toHaveBeenCalledTimes(1);
    expect(mockData.getSites).not.toHaveBeenCalled();
    expect(reads()).toEqual([]);
  });

  it("runs the guards before it returns the page: an administrator outside a visit is sent away, whatever frame the shared layout chose", async () => {
    for (const to of ["/login", "/account/change-password", "/admin/sites?support=ended"]) {
      mockData.getCustomerContext.mockRejectedValue(new Error(`REDIRECT ${to}`));
      await expect(SitesLayout({ children: child }), to).rejects.toThrow(`REDIRECT ${to}`);
    }
  });

  it("puts the load error in place of the site's pages when who the person is could not be read, inside the one frame", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null, loadError: true, capabilities: null }));
    const alone = html(await SitesLayout({ children: child }));
    expect(alone).toContain(en.shell.loadErrorTitle);
    expect(alone.match(/<h1/g)).toHaveLength(1);
    expect(alone).toMatch(new RegExp(`<h1[^>]*>${en.apps.list.title}</h1>`));
    expect(alone).not.toContain("<p>child</p>");
    expect(alone).not.toMatch(/<aside|<main/); // the header is the page's own, not the frame's top bar
    const h = html(await CustomerGroupLayout({ children: await SitesLayout({ children: child }) }));
    expect(h).toContain("<aside");
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(inMain(h)).toContain(en.shell.loadErrorTitle);
    expect(h.split(en.shell.loadErrorTitle)).toHaveLength(2);
    expect(h).not.toContain("<p>child</p>");
  });

  it("awaits getCustomerContext and mounts no frame in its code", () => {
    const text = fs.readFileSync(path.resolve(__dirname, "../src/app/(customer)/sites/layout.tsx"), "utf-8");
    expect(text).toMatch(/await getCustomerContext\(\)/);
    expect(text).not.toMatch(/CustomerLayout|AdminLayout|AppShell|customer-layout/);
  });
});

describe("the apps, the sites and the account pages share one layout", () => {
  const src = path.resolve(__dirname, "../src");
  const exists = (rel: string) => fs.existsSync(path.join(src, rel));
  const layoutsUnder = (dir: string): string[] =>
    fs.readdirSync(path.join(src, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? layoutsUnder(`${dir}/${e.name}`) : e.name === "layout.tsx" ? [`${dir}/${e.name}`] : [],
    );
  /** The layouts a page's address goes through, outermost first: each folder from `app` down to the page that holds a layout. */
  const layoutChain = (pageFile: string): string[] => {
    const folders = pageFile.split("/").slice(0, -1);
    return folders.map((_, i) => `${folders.slice(0, i + 1).join("/")}/layout.tsx`).filter(exists);
  };
  const appPages = ["apps", "apps/new", "apps/new/[templateId]", "apps/[stackId]"];
  const accountPages = ["account", "account/notifications"];
  const sitePages = [
    "sites",
    "sites/new",
    "sites/[siteId]",
    "sites/[siteId]/backups",
    "sites/[siteId]/database",
    "sites/[siteId]/domains",
    "sites/[siteId]/files",
    "sites/[siteId]/files/sftp",
    "sites/[siteId]/logs",
    "sites/[siteId]/wordpress",
    "sites/[siteId]/wordpress/import",
  ];
  const frame = /CustomerLayout|AdminLayout|AppShell|customer-layout/;

  it("has the apps, the sites and the account pages under one route group, each reaching the shared layout straight after the root layout", () => {
    expect(exists("app/(customer)/layout.tsx")).toBe(true);
    for (const page of [...appPages, ...accountPages, ...sitePages]) {
      const file = `app/(customer)/${page}/page.tsx`;
      expect(exists(file), page).toBe(true);
      expect(layoutChain(file).slice(0, 2), page).toEqual(["app/layout.tsx", "app/(customer)/layout.tsx"]);
    }
    // The site pages also go through the sites layout, which holds the guards.
    expect(layoutChain("app/(customer)/sites/[siteId]/files/sftp/page.tsx")).toEqual([
      "app/layout.tsx",
      "app/(customer)/layout.tsx",
      "app/(customer)/sites/layout.tsx",
      "app/(customer)/sites/[siteId]/layout.tsx",
    ]);
  });

  it("has no layout below the shared one that mounts a frame: it would mount its own when the person moves between pages", () => {
    const below = layoutsUnder("app/(customer)").filter((l) => l !== "app/(customer)/layout.tsx");
    expect(below).toContain("app/(customer)/sites/layout.tsx");
    for (const layout of below) expect(fs.readFileSync(path.join(src, layout), "utf-8"), layout).not.toMatch(frame);
  });

  it("the pages of the sites are content only: they mount no frame of their own", () => {
    const files = (dir: string): string[] =>
      fs.readdirSync(path.join(src, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) && e.name !== "customer-layout.tsx" ? [`${dir}/${e.name}`] : [],
      );
    const pages = files("app/(customer)/sites");
    expect(pages.length).toBeGreaterThan(10);
    for (const file of pages) expect(fs.readFileSync(path.join(src, file), "utf-8"), file).not.toMatch(frame);
  });

  it("leaves no second copy of those pages behind, and keeps the page that has no frame where it was", () => {
    expect(exists("app/sites")).toBe(false);
    for (const old of ["apps/layout.tsx", "apps/page.tsx", "apps/[stackId]/page.tsx", "account/page.tsx", "account/notifications/page.tsx", "sites/layout.tsx", "sites/page.tsx", "sites/[siteId]/page.tsx"]) {
      expect(exists(`app/${old}`), old).toBe(false);
    }
    expect(exists("app/account/change-password/page.tsx")).toBe(true);
  });

  it("the account pages are content only: they mount no frame of their own", () => {
    for (const page of ["account/page.tsx", "account/notifications/page.tsx"]) {
      const text = fs.readFileSync(path.join(src, "app/(customer)", page), "utf-8");
      expect(text, page).not.toMatch(/CustomerLayout|AdminLayout|customer-layout/);
    }
  });

  it("an account page alone renders no sidebar, no top bar and no main: the shared layout holds them", async () => {
    answer({ "v1/me": ok({ user: { name: "Someone", totpEnabled: false }, memberships: [{ organizationId: ORG, organizationStatus: "active" }], platformCapabilities: {} }) });
    for (const page of [AccountPage, AccountNotificationsPage]) {
      const h = html(await page());
      expect(h).not.toContain("<aside");
      // The top bar is the shell's `header`; the page's own header (its title and sentence) is not it.
      expect(h).not.toMatch(/<header[^>]*\bh-14\b/);
      expect(h).not.toContain("<main");
    }
  });
});

describe("the account page, for a customer", () => {
  const me = (over: Record<string, unknown> = {}) =>
    ok({ user: { name: "Someone", totpEnabled: false }, memberships: [{ organizationId: ORG, organizationStatus: "active" }], platformCapabilities: {}, ...over });

  it("is in the customer's frame, with the Account row current, and reads the person and the list of applications", async () => {
    nav.pathname = "/account";
    answer({ "v1/me": me(), "v1/me/email-change": ok(null), "v1/me/change-requests": ok([]), [STACKS]: ok([stack("k1", "Notes board")]) });
    const h = html(await inGroup(AccountPage()));
    expect(h).toContain("<aside");
    expect(h).toContain(`<nav aria-label="${en.shell.breadcrumb}"`);
    expect(anchor(h, "/account")).toContain('aria-current="page"');
    expect(anchor(h, "/account/notifications")).not.toContain("aria-current");
    expectHome(h);
    expect(entry(h)?.tag).not.toContain("aria-current");
    expect(h).toContain(en.account.passwordTitle);
    expect(h.match(/<main/g)).toHaveLength(1);
    // The layout reads the context and the lists, the page reads the person: Vitest does not cache, so the paths are a set.
    expect(new Set(reads())).toEqual(new Set(["v1/me", "v1/me/email-change", "v1/me/change-requests", STACKS]));
    expect(mockData.getSites).toHaveBeenCalledWith(ORG);
  });

  it("still shows the password card in the frame when /v1/me fails, and the layout does not put its load error in its place", async () => {
    nav.pathname = "/account";
    // The layout's own read failed too (loadError), so the page's `pageHandlesLoadError` is what keeps the card in the main.
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null, loadError: true, capabilities: null }));
    answer({});
    const h = html(await inGroup(AccountPage()));
    expect(h).toContain("<aside");
    expect(inMain(h)).toContain(en.account.passwordTitle);
    expect(inMain(h)).toContain(en.account.loadError);
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).not.toContain(en.shell.loadErrorTitle);
  });
});

describe("the notifications page, for a customer", () => {
  it("is in the customer's frame, with Notifications current and one main", async () => {
    nav.pathname = "/account/notifications";
    answer({
      "v1/me": ok({ user: { name: "Someone", totpEnabled: false }, memberships: [{ organizationId: ORG, organizationStatus: "active" }], platformCapabilities: {} }),
      [STACKS]: ok([stack("k1", "Notes board")]),
    });
    const h = html(await inGroup(AccountNotificationsPage()));
    expect(h).toContain("<aside");
    expect(anchor(h, "/account/notifications")).toContain('aria-current="page"');
    expect(anchor(h, "/account")).not.toContain("aria-current");
    expect(h).toContain(en.notifications.title);
    expect(h.match(/<main/g)).toHaveLength(1);
  });

  it("answers for its own failed read in the frame, and the layout does not put its load error in its place", async () => {
    nav.pathname = "/account/notifications";
    // The layout's own read failed too (loadError), so the page's `pageHandlesLoadError` is what keeps the page in the main.
    mockData.getCustomerContext.mockResolvedValue(context({ orgId: null, loadError: true, capabilities: null }));
    answer({});
    const h = html(await inGroup(AccountNotificationsPage()));
    expect(h).toContain("<aside");
    expect(inMain(h)).toContain(en.notifications.title);
    expect(inMain(h)).toContain(en.shell.loadErrorBody);
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).not.toContain(en.shell.loadErrorTitle);
  });
});

describe("the site layout", () => {
  it("draws the one header of the site and no tabs: the sidebar owns the list of pages", async () => {
    mockData.getSite.mockResolvedValue({
      ok: true,
      data: {
        id: "s1",
        organizationId: ORG,
        name: "Blog",
        slug: "blog",
        status: "ready",
        siteType: "wordpress",
        domains: [],
        driftSummary: { totalServices: 0, inSyncCount: 0, driftedCount: 0, unknownCount: 0, overallDriftStatus: "in_sync" },
      } as unknown as SiteDetailDto,
    });
    const h = html((await SiteLayout({ children: createElement("p", null, "child"), params: Promise.resolve({ siteId: "s1" }) })) as ReactNode);
    expect(h.match(/<h1/g)).toHaveLength(1);
    expect(h).toContain("Blog");
    expect(h).toContain("<p>child</p>");
    expect(h).not.toContain(`aria-label="${en.site.tabsLabel}"`);
    expect(h).not.toContain('href="/sites/s1/domains"');
  });

  it("names the page when the site could not be read: the list's name, one h1, no site header", async () => {
    mockData.getSite.mockResolvedValue({ ok: false, outcome: "error" });
    const h = html((await SiteLayout({ children: createElement("p", null, "child"), params: Promise.resolve({ siteId: "s1" }) })) as ReactNode);
    expect(h.match(/<h1/g)).toHaveLength(1);
    expect(h).toMatch(new RegExp(`<h1[^>]*>${en.apps.list.title}</h1>`));
    expect(h).toContain(en.shell.loadErrorTitle);
    expect(h).not.toContain("<p>child</p>");
  });

  it("names the page 'Applications' in a support visit when the site could not be read", async () => {
    mockData.getCustomerContext.mockResolvedValue(context({ support: { organizationId: ORG, organizationName: "Customer A", expiresAt: NOW } }));
    mockData.getSite.mockResolvedValue({ ok: false, outcome: "error" });
    const h = html((await SiteLayout({ children: null, params: Promise.resolve({ siteId: "s1" }) })) as ReactNode);
    expect(h).toMatch(new RegExp(`<h1[^>]*>${en.apps.nav}</h1>`));
  });

  it("names the failed sites layout 'Applications' for an administrator's session", async () => {
    mockData.getCustomerContext.mockResolvedValue(
      context({ orgId: null, loadError: true, capabilities: null, session: { csrfToken: "csrf", user: { name: "Admin", isServerAdmin: true } } }),
    );
    const h = html(await SitesLayout({ children: null }));
    expect(h).toMatch(new RegExp(`<h1[^>]*>${en.apps.nav}</h1>`));
  });
});

describe("the old parts", () => {
  it("the customer's top bar and the site tabs are gone", () => {
    for (const file of ["components/customer/top-bar.tsx", "components/customer/site-tabs.tsx"]) {
      expect(fs.existsSync(path.resolve(__dirname, "../src", file)), file).toBe(false);
    }
  });
});
