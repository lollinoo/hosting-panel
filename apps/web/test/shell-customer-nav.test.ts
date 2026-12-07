// The customer's shell parts (DESIGN.md, "The shell"): the site pages, the sidebar, the account switcher with its end-visit
// action, and the breadcrumb. The menu renders its items inline here, because the real dropdown renders only its trigger on
// the server.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_BRANDING, PLATFORM_OPS_ORG_ID, type PlatformCapabilitiesDto, type SupportAccessDto } from "@hosting-panel/contracts";
import { errorMessage, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { BrandingProvider } from "@/branding/provider";
import { CSRF_STALE_CODE } from "@/lib/csrf-stale";
import { brandMark } from "@/lib/initials";
import { FOCUS_RING } from "@/components/ui/focus";

let pathname = "/apps";
let params: Record<string, string> = {};
vi.mock("next/navigation", () => ({ usePathname: () => pathname, useParams: () => params }));
// The menu's items render only when it is open: render them inline. Each part is its own component, so a test can tell them apart.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement: h, Fragment } = await import("react");
  const part = () => ({ children }: { children?: ReactNode }) => h(Fragment, null, children);
  return {
    DropdownMenu: part(),
    DropdownMenuTrigger: part(),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h("div", { "data-menu": "" }, children),
    DropdownMenuItem: part(),
    DropdownMenuLabel: part(),
    DropdownMenuSeparator: () => h("hr"),
    DropdownMenuRadioGroup: part(),
    DropdownMenuRadioItem: part(),
  };
});

import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import type { AppLink } from "@/components/app-stacks/app-stack-view";
import { CustomerBreadcrumb, customerCrumbs } from "@/components/customer/customer-breadcrumb";
import { CustomerSidebarNav } from "@/components/customer/customer-sidebar";
import { CustomerSwitcher, switcherCount } from "@/components/customer/account-switcher";
import { siteNavKind, sitePagesFor, unknownSiteNav } from "@/components/customer/site-nav";
import { SITE_TABS, sitePages } from "@/components/customer/site-pages";
import { WEB_SITE_TYPES } from "@/site-types";
import { callHooks, els, textOf } from "./hook-runtime";

const GUARD_MESSAGE = "Token CSRF non valido o non corrispondente";
/** What the BFF guard answers for a token that is not the session's (bff-guard.ts). */
const STALE = {
  error: { code: "PERMISSION_DENIED", message: GUARD_MESSAGE, details: [{ field: "X-CSRF-Token", message: GUARD_MESSAGE, reason: "csrf_token_stale" }] },
};

const apps: AppLink[] = [
  { kind: "site", id: "s1", name: "shop.example.com", label: "WordPress" },
  { kind: "stack", id: "st1", name: "Wiki", label: "Wiki.js" },
];
const caps = { wordpressToolsAvailable: true } as PlatformCapabilitiesDto;
const WP = WEB_SITE_TYPES.wordpress;
const SITE_PAGE_HREFS = [
  "/sites/s1",
  "/sites/s1/wordpress",
  "/sites/s1/domains",
  "/sites/s1/files",
  "/sites/s1/database",
  "/sites/s1/backups",
  "/sites/s1/logs",
];

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }));
const unescape = (value: string) => value.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const classList = (value: string) => unescape(value).split(/\s+/);

/** Every `<a>` of the markup in order: its address, its classes, whether it is the current page, and its text. */
function links(markup: string) {
  return [...markup.matchAll(/<a\s([^>]*)>(.*?)<\/a>/gs)].map((found) => ({
    href: /href="([^"]*)"/.exec(found[1]!)?.[1] ?? "",
    classes: classList(/class="([^"]*)"/.exec(found[1]!)?.[1] ?? ""),
    current: /aria-current="page"/.test(found[1]!),
    text: unescape(found[2]!.replace(/<[^>]*>/g, "")),
  }));
}
/** The opening tag of the first element in the markup that carries the attribute. */
const tagWith = (markup: string, attribute: string) => {
  const found = new RegExp(`<[a-z]+\\s[^>]*${attribute}[^>]*>`).exec(markup);
  if (!found) throw new Error(`no element with ${attribute}`);
  return unescape(found[0]);
};
const classesOf = (tag: string) => classList(/class="([^"]*)"/.exec(tag)?.[1] ?? "");
/** The markup between the two ends of the one element that opens with `open`. */
const between = (markup: string, open: string, close: string) => {
  const from = markup.indexOf(open);
  if (from < 0) throw new Error(`no ${open}`);
  return markup.slice(from, markup.indexOf(close, from) + close.length);
};

const sidebar = (m: Messages, over: Partial<Parameters<typeof CustomerSidebarNav>[0]> = {}) =>
  html(m, createElement(CustomerSidebarNav, { apps, siteNav: { s1: siteNavKind("wordpress", caps) }, unknownSite: unknownSiteNav(caps), ...over }));

const visit = (over: Partial<SupportAccessDto> = {}): SupportAccessDto => ({
  organizationId: "org_v",
  organizationName: "Visited Co",
  expiresAt: "2026-12-07T10:00:00.000Z",
  ...over,
});
const switcherProps = { customerName: "Example Furniture", apps, support: null, csrfToken: "csrf" } as const;

beforeEach(() => {
  pathname = "/apps";
  params = {};
});
afterEach(() => vi.unstubAllGlobals());

describe("sitePages", () => {
  it("lists the six pages of a managed site, in the tabs' order", () => {
    expect(sitePages("s1", { typeTabs: [], managed: true }).map((p) => p.href)).toEqual([
      "/sites/s1",
      "/sites/s1/domains",
      "/sites/s1/files",
      "/sites/s1/database",
      "/sites/s1/backups",
      "/sites/s1/logs",
    ]);
  });

  it("puts the type's own pages right after the overview", () => {
    const pages = sitePages("s1", { typeTabs: WP.tabs, managed: true });
    expect(pages.map((p) => p.href)).toEqual(SITE_PAGE_HREFS);
    expect(pages.map((p) => p.key)).toEqual(["overview", "wordpress", "domains", "files", "database", "backups", "logs"]);
  });

  it("gives a site that is not managed its overview alone", () => {
    expect(sitePages("s1", { typeTabs: WP.tabs, managed: false })).toEqual([{ key: "overview", href: "/sites/s1" }]);
  });

  it("keeps SITE_TABS as it was", () => {
    expect(SITE_TABS.map((t) => t.key)).toEqual(["overview", "domains", "files", "database", "backups", "logs"]);
    expect(SITE_TABS[2]!.href("s1")).toBe("/sites/s1/files");
  });
});

describe("siteNavKind", () => {
  it("gives a WordPress site the WordPress pages, when the server has the tools", () => {
    expect(siteNavKind("wordpress", caps)).toEqual({ typeTabs: WP.tabs, managed: true });
  });

  it("keeps the site managed but drops the type's pages when the tools are not there", () => {
    expect(siteNavKind("wordpress", {} as PlatformCapabilitiesDto)).toEqual({ typeTabs: [], managed: true });
    expect(siteNavKind("wordpress", null)).toEqual({ typeTabs: [], managed: true });
  });

  it("does not manage a site with no type, or one this release does not know", () => {
    expect(siteNavKind(null, caps)).toEqual({ typeTabs: [], managed: false });
    expect(siteNavKind("unknown", caps)).toEqual({ typeTabs: [], managed: false });
  });

  it("sitePagesFor is the pages of the kind", () => {
    expect(sitePagesFor({ id: "s1", siteType: "wordpress" }, caps)).toEqual(sitePages("s1", siteNavKind("wordpress", caps)));
    expect(sitePagesFor({ id: "s1", siteType: null }, caps)).toEqual([{ key: "overview", href: "/sites/s1" }]);
  });

  it("a site the list does not know holds every available type's pages", () => {
    expect(unknownSiteNav(caps)).toEqual({ typeTabs: WP.tabs, managed: true });
    expect(unknownSiteNav({} as PlatformCapabilitiesDto)).toEqual({ typeTabs: [], managed: true });
    expect(unknownSiteNav(undefined)).toEqual({ typeTabs: [], managed: true });
  });
});

describe("the sidebar on the list pages", () => {
  it("is a nav named Navigation: Your applications, then the Account group", () => {
    const markup = sidebar(en);
    expect(markup.startsWith('<nav aria-label="Navigation">')).toBe(true);
    const found = links(markup);
    expect(found.map((l) => l.href)).toEqual(["/apps", "/account/notifications", "/account"]);
    expect(found[0]).toMatchObject({ text: "Your applications", current: true });
    const label = /<p id="([^"]+)" class="([^"]*)">Account<\/p>/.exec(markup);
    expect(label).not.toBeNull();
    expect(classesOf(`class="${label![2]}"`)).toEqual(expect.arrayContaining(["text-label", "text-faint"]));
    expect(markup.indexOf(label![0])).toBeGreaterThan(markup.indexOf('href="/apps"'));
    expect(markup.indexOf(label![0])).toBeLessThan(markup.indexOf('href="/account/notifications"'));
    expect(markup).toContain(`<div role="group" aria-labelledby="${label![1]}">`);
  });

  it("says it in Italian", () => {
    const markup = sidebar(itMsgs);
    expect(markup).toContain('aria-label="Navigazione"');
    expect(links(markup).map((l) => l.text)).toEqual([itMsgs.shell.yourSites, itMsgs.shell.notifications, itMsgs.shell.account]);
  });

  it("marks Your applications on the new application page, and on the old list address", () => {
    for (const p of ["/apps/new", "/sites/new", "/sites"]) {
      pathname = p;
      expect(links(sidebar(en)).filter((l) => l.current).map((l) => l.href), p).toEqual(["/apps"]);
    }
  });

  it("leaves the Notifications row out when told so (a support visit), and keeps Account", () => {
    for (const where of [{}, { siteId: "s1" }, { stackId: "st1" }] as Record<string, string>[]) {
      params = where;
      const markup = sidebar(en, { notifications: false });
      expect(markup).not.toContain("/account/notifications");
      expect(markup).not.toContain(en.shell.notifications);
      expect(links(markup).map((l) => l.href)).toContain("/account");
      expect(markup).toContain(`>${en.shell.account}</p>`);
    }
    expect(links(sidebar(en, { notifications: true })).map((l) => l.href)).toContain("/account/notifications");
  });

  it("calls the list Applications during a support visit, in both languages, and keeps the address", () => {
    expect(links(sidebar(en, { visit: true }))[0]).toMatchObject({ href: "/apps", text: "Applications", current: true });
    expect(links(sidebar(itMsgs, { visit: true }))[0]).toMatchObject({ href: "/apps", text: "Applicazioni", current: true });
    expect(links(sidebar(en, { visit: false }))[0]).toMatchObject({ text: "Your applications" });
    expect(sidebar(en, { visit: true })).not.toContain("Your applications");
  });

  it("marks Notifications on its own, and Account on its own", () => {
    pathname = "/account/notifications";
    expect(links(sidebar(en)).filter((l) => l.current).map((l) => l.href)).toEqual(["/account/notifications"]);
    pathname = "/account";
    expect(links(sidebar(en)).filter((l) => l.current).map((l) => l.href)).toEqual(["/account"]);
  });

  it("uses the row recipe and no size utility", () => {
    const first = links(sidebar(en))[0]!;
    for (const c of ["h-8.5", "min-w-0", "bg-accent-soft", "text-accent", ...FOCUS_RING.split(" ")]) expect(first.classes, c).toContain(c);
  });
});

describe("the sidebar inside a site", () => {
  beforeEach(() => {
    pathname = "/sites/s1/domains";
    params = { siteId: "s1" };
  });

  it("opens with a back link to the list, never the current page", () => {
    const back = links(sidebar(en))[0]!;
    expect(back).toMatchObject({ href: "/apps", text: "Your applications", current: false });
  });

  it("calls its way back Applications during a support visit", () => {
    expect(links(sidebar(en, { visit: true }))[0]).toMatchObject({ href: "/apps", text: "Applications", current: false });
    expect(links(sidebar(itMsgs, { visit: true }))[0]).toMatchObject({ href: "/apps", text: "Applicazioni", current: false });
    expect(sidebar(en, { visit: true })).not.toContain("Your applications");
  });

  it("shows a card with the name, cut when it is long, and the kind", () => {
    const markup = sidebar(en);
    const card = between(markup, '<div class="rounded-lg border bg-surface', "</div>");
    expect(classesOf(card)).toEqual(expect.arrayContaining(["rounded-lg", "border", "bg-surface", "px-2.5", "py-2"]));
    const name = tagWith(card, 'title="shop.example.com"');
    expect(classesOf(name)).toEqual(expect.arrayContaining(["block", "truncate", "text-body", "font-semibold"]));
    expect(card).toMatch(/>shop\.example\.com<\/span>/);
    const kind = tagWith(card, "text-caption");
    expect(classesOf(kind)).toEqual(expect.arrayContaining(["block", "truncate", "text-caption", "text-muted-2"]));
    expect(card).toMatch(/>WordPress<\/span>/);
  });

  it("lists the seven pages in a list named Application sections, with the open one marked", () => {
    const markup = sidebar(en);
    const list = between(markup, '<ul aria-label="Application sections"', "</ul>");
    const found = links(list);
    expect(found.map((l) => l.href)).toEqual(SITE_PAGE_HREFS);
    expect(found.filter((l) => l.current).map((l) => l.href)).toEqual(["/sites/s1/domains"]);
    expect(found.map((l) => l.text)).toEqual(["Overview", "WordPress", "Web addresses", "Files", "Database", "Backups", "Logs"]);
  });

  it("follows with the Account group", () => {
    const markup = sidebar(en);
    expect(links(markup).map((l) => l.href).slice(-2)).toEqual(["/account/notifications", "/account"]);
    expect(markup.indexOf(">Account</p>")).toBeGreaterThan(markup.indexOf("</ul>"));
  });

  it("marks only the overview on the site's own page, and a page under a page", () => {
    pathname = "/sites/s1";
    expect(links(sidebar(en)).filter((l) => l.current).map((l) => l.href)).toEqual(["/sites/s1"]);
    pathname = "/sites/s1/files/sftp";
    expect(links(sidebar(en)).filter((l) => l.current).map((l) => l.href)).toEqual(["/sites/s1/files"]);
  });

  it("gives a site that is not managed its overview alone", () => {
    const list = between(sidebar(en, { siteNav: { s1: siteNavKind(null, caps) } }), '<ul aria-label="Application sections"', "</ul>");
    expect(links(list).map((l) => l.href)).toEqual(["/sites/s1"]);
  });
});

describe("the sidebar inside an application", () => {
  it("lists the application's pages, marks the one open, and has a card with the application and its kind", () => {
    pathname = "/apps/st1";
    params = { stackId: "st1" };
    const markup = sidebar(en);
    const list = between(markup, '<ul aria-label="Application sections"', "</ul>");
    expect(links(list)).toEqual([
      expect.objectContaining({ href: "/apps/st1", text: "Overview", current: true }),
      expect.objectContaining({ href: "/apps/st1/logs", text: "Logs", current: false }),
      expect.objectContaining({ href: "/apps/st1/domains", text: "Web addresses", current: false }),
      expect.objectContaining({ href: "/apps/st1/data", text: "Data and backups", current: false }),
      expect.objectContaining({ href: "/apps/st1/tasks", text: "Tasks", current: false }),
      expect.objectContaining({ href: "/apps/st1/settings", text: "Settings", current: false }),
    ]);
    const card = between(markup, '<div class="rounded-lg border bg-surface', "</div>");
    expect(card).toMatch(/>Wiki<\/span>/);
    expect(card).toMatch(/>Wiki\.js<\/span>/);
    expect(links(markup)[0]).toMatchObject({ href: "/apps", current: false });
  });
});

describe("the sidebar on a page of an application", () => {
  it("marks that page and not the overview, and names the pages in Italian", () => {
    pathname = "/apps/st1/data";
    params = { stackId: "st1" };
    const list = between(sidebar(itMsgs), '<ul aria-label="Sezioni dell&#x27;applicazione"', "</ul>");
    expect(links(list).map((l) => [l.text, l.current])).toEqual([
      ["Panoramica", false],
      ["Log", false],
      ["Indirizzi web", false],
      ["Dati e backup", true],
      ["Attività", false],
      ["Impostazioni", false],
    ]);
  });
});

describe("the sidebar inside a site the list does not know", () => {
  it("has no card, and the pages of the kind it was given", () => {
    pathname = "/sites/s9";
    params = { siteId: "s9" };
    const markup = sidebar(en);
    expect(markup).not.toContain("rounded-lg border bg-surface");
    const list = between(markup, '<ul aria-label="Application sections"', "</ul>");
    expect(links(list).map((l) => l.href)).toEqual(sitePages("s9", unknownSiteNav(caps)).map((p) => p.href));
  });
});

describe("switcherCount", () => {
  it.each([
    [en, 0, "No applications"],
    [en, 1, "1 application"],
    [en, 3, "3 applications"],
    [itMsgs, 0, "Nessuna applicazione"],
    [itMsgs, 1, "1 applicazione"],
    [itMsgs, 3, "3 applicazioni"],
  ] as const)("%#: %j applications", (m, n, want) => {
    expect(switcherCount(m, n)).toBe(want);
  });
});

describe("the switcher", () => {
  const markup = () => html(en, createElement(CustomerSwitcher, switcherProps));

  it("is a button named after the customer, with the focus ring and a hover ground", () => {
    const trigger = tagWith(markup(), 'aria-label="Switch application: Example Furniture"');
    expect(trigger.startsWith("<button")).toBe(true);
    for (const c of ["flex", "w-full", "min-w-0", "hover:bg-hover", ...FOCUS_RING.split(" ")]) expect(classesOf(trigger), c).toContain(c);
    expect(trigger).not.toContain("outline-none");
  });

  it("holds the mark, the name that is cut when long, and how many applications there are", () => {
    const body = between(markup(), "<button", "</button>");
    const mark = /<span aria-hidden="true" class="([^"]*)">EF<\/span>/.exec(body);
    expect(mark).not.toBeNull();
    expect(classList(mark![1]!)).toEqual(expect.arrayContaining(["bg-accent", "text-on-accent", "size-8", "rounded-md"]));
    const name = /<span title="Example Furniture" class="([^"]*)">Example Furniture<\/span>/.exec(body);
    expect(name).not.toBeNull();
    expect(classList(name![1]!)).toEqual(expect.arrayContaining(["truncate", "text-body", "font-semibold"]));
    expect(body).toMatch(/<span class="[^"]*text-caption[^"]*">2 applications<\/span>/);
    expect(body).toContain("<svg");
  });

  it("opens the menu of today's top bar: the label, every application with its kind, then New application", () => {
    const menu = markup().split("data-menu")[1]!;
    expect(menu.indexOf("Your applications")).toBeGreaterThan(-1);
    const found = links(menu);
    expect(found.map((l) => l.href)).toEqual(["/sites/s1", "/apps/st1", "/apps/new"]);
    expect(found[0]!.text).toBe("shop.example.comWordPress");
    expect(found[1]!.text).toBe("WikiWiki.js");
    expect(found[2]!.text).toBe("New application");
    expect(menu.indexOf("Your applications")).toBeLessThan(menu.indexOf('href="/sites/s1"'));
    expect(menu.indexOf("<hr")).toBeGreaterThan(menu.indexOf("Your applications"));
    expect(found.some((l) => l.current)).toBe(false);
  });

  it("labels the list «Your applications» outside a visit", () => {
    const menu = markup().split("data-menu")[1]!;
    expect(menu).toContain(en.shell.yourSites);
    expect(menu).not.toContain(`>${en.apps.nav}<`);
    expect(html(itMsgs, createElement(CustomerSwitcher, switcherProps)).split("data-menu")[1]).toContain(itMsgs.shell.yourSites);
  });

  it("marks the application the person is in", () => {
    params = { siteId: "s1" };
    expect(links(markup().split("data-menu")[1]!).filter((l) => l.current).map((l) => l.href)).toEqual(["/sites/s1"]);
    params = { stackId: "st1" };
    expect(links(markup().split("data-menu")[1]!).filter((l) => l.current).map((l) => l.href)).toEqual(["/apps/st1"]);
  });

  it("shows with no application: it says so, and the menu only offers a new one", () => {
    const empty = html(en, createElement(CustomerSwitcher, { ...switcherProps, apps: [] }));
    expect(empty).toContain("No applications");
    expect(links(empty.split("data-menu")[1]!).map((l) => l.href)).toEqual(["/apps/new"]);
  });

  it("says one application in the singular", () => {
    expect(html(en, createElement(CustomerSwitcher, { ...switcherProps, apps: [apps[0]!] }))).toContain("1 application<");
  });

  it("names the panel for a customer without a name", () => {
    const named = html(en, createElement(CustomerSwitcher, { ...switcherProps, customerName: null }));
    expect(named).toContain(`aria-label="Switch application: ${DEFAULT_BRANDING.name}"`);
    expect(named).toContain(`title="${DEFAULT_BRANDING.name}"`);
  });

  it("names the panel by the name the administrator chose, for a customer without a name", () => {
    const named = html(
      en,
      createElement(BrandingProvider, { branding: { name: "Studio Rossi", accent: "rose" }, children: createElement(CustomerSwitcher, { ...switcherProps, customerName: null }) }),
    );
    expect(named).toContain('aria-label="Switch application: Studio Rossi"');
    expect(named).toContain('title="Studio Rossi"');
    expect(named).not.toContain(DEFAULT_BRANDING.name);
  });

  it("keeps naming a customer that has a name, whatever the panel is called", () => {
    const named = html(
      en,
      createElement(BrandingProvider, { branding: { name: "Studio Rossi", accent: "rose" }, children: createElement(CustomerSwitcher, switcherProps) }),
    );
    expect(named).toContain('aria-label="Switch application: Example Furniture"');
    expect(named).not.toContain("Studio Rossi");
  });

  it("draws the panel's own mark for a customer without a name, the same as the sidebar and the sign-in pages", () => {
    const withPanel = (customerName: string | null) =>
      html(
        en,
        createElement(BrandingProvider, {
          branding: { name: "Studio Rossi Web", accent: "rose" },
          children: createElement(CustomerSwitcher, { ...switcherProps, customerName }),
        }),
      );
    // The first letters of the first two words, not of the first and the last.
    expect(withPanel(null)).toContain(`>${brandMark("Studio Rossi Web")}</span>`);
    expect(withPanel(null)).toContain(">SR</span>");
    expect(withPanel(null)).not.toContain(">SW</span>");
    // A customer's name keeps the person's mark: first and last word.
    expect(withPanel("Maria Anna Rossi")).toContain(">MR</span>");
  });

  it("speaks Italian", () => {
    const it2 = html(itMsgs, createElement(CustomerSwitcher, switcherProps));
    expect(it2).toContain('aria-label="Cambia applicazione: Example Furniture"');
    expect(it2).toContain("2 applicazioni");
  });
});

describe("the switcher during a support visit", () => {
  const props = { ...switcherProps, support: visit() };

  it("names the visited customer", () => {
    const markup = html(en, createElement(CustomerSwitcher, props));
    expect(markup).toContain('aria-label="Switch application: Visited Co"');
    expect(markup).toContain('title="Visited Co"');
    expect(markup).not.toContain("Example Furniture");
  });

  it("labels the list «Applications», as the sidebar and the path do, and not «Your applications»", () => {
    for (const [m, label, own] of [[en, en.apps.nav, en.shell.yourSites], [itMsgs, itMsgs.apps.nav, itMsgs.shell.yourSites]] as const) {
      const menu = html(m, createElement(CustomerSwitcher, { ...props, apps })).split("data-menu")[1]!;
      expect(menu.indexOf(label), m.apps.nav).toBeGreaterThan(-1);
      expect(menu).not.toContain(own);
      expect(menu.indexOf(label)).toBeLessThan(menu.indexOf('href="/sites/s1"'));
    }
  });

  it("names applications with no customer for the holding organisation", () => {
    const markup = html(en, createElement(CustomerSwitcher, { ...props, support: visit({ organizationId: PLATFORM_OPS_ORG_ID, organizationName: "Ops" }) }));
    expect(markup).toContain(`aria-label="Switch application: ${en.shell.switcher.unassigned}"`);
    expect(markup).not.toContain("Ops");
  });

  it("ends the menu with a separator and the end-visit action, which is on while nothing is running", () => {
    const { tree } = callHooks(CustomerSwitcher, props, en);
    const tail = els(tree).filter((e) => e.type === DropdownMenuSeparator || e.type === DropdownMenuItem);
    expect(tail.map((e) => (e.type === DropdownMenuSeparator ? "---" : textOf(e)))).toEqual(["---", en.shell.switcher.endVisit]);
    expect(tail[1]!.props.disabled).toBe(false);
    const markup = html(en, tree as ReactElement);
    expect(markup.lastIndexOf("<hr")).toBeGreaterThan(markup.indexOf('href="/apps/new"'));
    expect(markup.indexOf(en.shell.switcher.endVisit)).toBeGreaterThan(markup.lastIndexOf("<hr"));
  });

  it("turns the action off while the request runs", () => {
    const { tree } = callHooks(CustomerSwitcher, props, en, { 0: true });
    expect(els(tree).find((e) => e.type === DropdownMenuItem && textOf(e) === en.shell.switcher.endVisit)!.props.disabled).toBe(true);
  });

  it("ends the visit with the CSRF token, then goes to the administration", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const assign = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { assign } });
    const { tree } = callHooks(CustomerSwitcher, props, en);
    const end = els(tree).find((e) => e.type === DropdownMenuItem && textOf(e) === en.shell.switcher.endVisit)!;
    await (end.props.onSelect as () => Promise<void>)();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/support-access", { method: "DELETE", headers: { "X-CSRF-Token": "csrf" } });
    expect(assign).toHaveBeenCalledWith("/admin/sites");
  });

  it("shows a refusal as an alert under the trigger, and says to reload for a stale token", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(STALE), { status: 403, headers: { "content-type": "application/json" } }));
    const assign = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { assign } });
    const { tree, sets } = callHooks(CustomerSwitcher, props, en);
    await (els(tree).find((e) => e.type === DropdownMenuItem && textOf(e) === en.shell.switcher.endVisit)!.props.onSelect as () => Promise<void>)();
    expect(sets).toContain(errorMessage(en, CSRF_STALE_CODE));
    expect(assign).not.toHaveBeenCalled();

    // Slot 0 is `busy` and slot 1 is `error`: the visit hook holds the only state of the switcher.
    const shown = callHooks(CustomerSwitcher, props, en, { 1: "Refused" }).tree;
    const markup = html(en, shown as ReactElement);
    const alert = /<p role="alert" class="([^"]*)">Refused<\/p>/.exec(markup);
    expect(alert).not.toBeNull();
    expect(classList(alert![1]!)).toEqual(expect.arrayContaining(["text-destructive", "text-caption"]));
    expect(markup.indexOf('role="alert"')).toBeGreaterThan(markup.indexOf("</button>"));
  });

  it("has no end-visit action and no alert without a visit", () => {
    const { tree } = callHooks(CustomerSwitcher, switcherProps, en);
    expect(els(tree).some((e) => e.type === DropdownMenuItem && textOf(e) === en.shell.switcher.endVisit)).toBe(false);
    expect(html(en, tree as ReactElement)).not.toContain('role="alert"');
  });
});

describe("customerCrumbs", () => {
  const crumbs = (p: string, ids: { siteId?: string; stackId?: string } = {}) => customerCrumbs(en, p, ids, apps);
  const list = (href: string | null) => ({ label: "Your applications", href });

  it("the list is the page", () => {
    expect(crumbs("/apps")).toEqual([list(null)]);
  });

  it("the new application page is under the list, at either address", () => {
    expect(crumbs("/apps/new")).toEqual([list("/apps"), { label: "New application", href: null }]);
    expect(crumbs("/sites/new")).toEqual([list("/apps"), { label: "New application", href: null }]);
  });

  it("a site's overview is under the list", () => {
    expect(crumbs("/sites/s1", { siteId: "s1" })).toEqual([list("/apps"), { label: "shop.example.com", href: null }]);
  });

  it("a site's page is under the site", () => {
    expect(crumbs("/sites/s1/domains", { siteId: "s1" })).toEqual([
      list("/apps"),
      { label: "shop.example.com", href: "/sites/s1" },
      { label: "Web addresses", href: null },
    ]);
    expect(crumbs("/sites/s1/wordpress", { siteId: "s1" }).at(-1)).toEqual({ label: "WordPress", href: null });
  });

  it("a page under a page links to that page", () => {
    expect(crumbs("/sites/s1/files/sftp", { siteId: "s1" })).toEqual([
      list("/apps"),
      { label: "shop.example.com", href: "/sites/s1" },
      { label: "Files", href: "/sites/s1/files" },
    ]);
  });

  it("an application is under the list", () => {
    expect(crumbs("/apps/st1", { stackId: "st1" })).toEqual([list("/apps"), { label: "Wiki", href: null }]);
  });

  it("an application's page is under the application, named in the language in force", () => {
    expect(crumbs("/apps/st1/logs", { stackId: "st1" })).toEqual([list("/apps"), { label: "Wiki", href: "/apps/st1" }, { label: "Logs", href: null }]);
    expect(customerCrumbs(itMsgs, "/apps/st1/data", { stackId: "st1" }, apps).at(-1)).toEqual({ label: "Dati e backup", href: null });
    expect(crumbs("/apps/st1/elsewhere", { stackId: "st1" })).toEqual([list("/apps"), { label: "Wiki", href: "/apps/st1" }]);
  });

  it("the account pages have their own root", () => {
    expect(crumbs("/account")).toEqual([{ label: "Account", href: null }]);
    expect(crumbs("/account/notifications")).toEqual([
      { label: "Account", href: "/account" },
      { label: "Notifications", href: null },
    ]);
  });

  it("a site the list does not know has no name, and keeps the page", () => {
    expect(crumbs("/sites/s9/logs", { siteId: "s9" })).toEqual([list("/apps"), { label: "Logs", href: null }]);
    expect(crumbs("/sites/s9", { siteId: "s9" })).toEqual([list("/apps")]);
  });

  it("names a site's page by its address, which every page's address does as its key", () => {
    for (const tab of WP.tabs) expect(tab.path).toBe(tab.key);
    for (const tab of SITE_TABS.slice(1)) expect(tab.href("s1")).toBe(`/sites/s1/${tab.key}`);
    for (const page of sitePages("s1", { typeTabs: WP.tabs, managed: true }).slice(1)) {
      expect(crumbs(page.href, { siteId: "s1" }).at(-1)).toEqual({ label: en.site.tabs[page.key], href: null });
    }
  });

  it("calls the root Applications during a support visit, whichever page it leads to", () => {
    const visitCrumbs = (m: Messages, p: string, ids: { siteId?: string; stackId?: string } = {}) => customerCrumbs(m, p, ids, apps, true);
    expect(visitCrumbs(en, "/apps")).toEqual([{ label: "Applications", href: null }]);
    expect(visitCrumbs(en, "/apps/st1", { stackId: "st1" })[0]).toEqual({ label: "Applications", href: "/apps" });
    expect(visitCrumbs(en, "/apps/new")[0]).toEqual({ label: "Applications", href: "/apps" });
    expect(visitCrumbs(en, "/sites/s1/domains", { siteId: "s1" }).map((c) => c.label)).toEqual(["Applications", "shop.example.com", "Web addresses"]);
    expect(visitCrumbs(itMsgs, "/apps").map((c) => c.label)).toEqual(["Applicazioni"]);
    // The account pages have their own root, which the visit does not rename.
    expect(visitCrumbs(en, "/account")).toEqual([{ label: "Account", href: null }]);
    expect(customerCrumbs(en, "/apps", {}, apps, false)).toEqual([list(null)]);
  });

  it("speaks Italian", () => {
    expect(customerCrumbs(itMsgs, "/sites/s1/domains", { siteId: "s1" }, apps).map((c) => c.label)).toEqual([
      itMsgs.shell.yourSites,
      "shop.example.com",
      itMsgs.site.tabs.domains,
    ]);
  });

  it("the component reads the path and the parameters", () => {
    pathname = "/sites/s1/domains";
    params = { siteId: "s1" };
    const markup = html(en, createElement(CustomerBreadcrumb, { apps }));
    expect(markup).toContain('aria-label="Breadcrumb"');
    expect(links(markup).map((l) => l.href)).toEqual(["/apps", "/sites/s1"]);
    expect(markup).toMatch(/<span aria-current="page"[^>]*>Web addresses<\/span>/);
  });

  it("the component says Applications when told it is a support visit", () => {
    pathname = "/apps/st1";
    params = { stackId: "st1" };
    const markup = html(en, createElement(CustomerBreadcrumb, { apps, visit: true }));
    expect(links(markup).map((l) => l.text)).toEqual(["Applications"]);
    expect(markup).not.toContain("Your applications");
  });
});

describe("the files", () => {
  const src = path.resolve(__dirname, "../src");
  const FILES = [
    "components/customer/site-pages.ts",
    "components/customer/site-nav.ts",
    "components/customer/customer-sidebar.tsx",
    "components/customer/account-switcher.tsx",
    "components/customer/customer-breadcrumb.tsx",
  ];
  const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
  // The scans of ux-customer-tenancy.qa.test.ts (comments out) and ux-customer-copy.qa.test.ts (comments and imports out).
  const TENANCY = /cookies\s*\(|headers\s*\(|next\/headers|document\.cookie|useSearchParams|location\.(pathname|search|href)/;
  const ORG_FROM_URL = /params\b[^\n;]*\b(orgId|organizationId|orgSlug)\b|\b(orgId|organizationId|orgSlug)\b[^\n;]*=\s*await\s+(params|searchParams)/i;
  const JARGON = /\b(container|docker|image|volume|network|service|template|mariadb|job|organization|revision|drift|allocation|outbox|relay|smtp|postfix|spf|dkim|schema|contenitore|contenitori|immagine|immagini|volumi|servizio|servizi|rete|reti|revisione|revisioni|organizzazione|organizzazioni)\b|HCP-SPEC|AC-F|ADR-/i;
  const noComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const noImports = (t: string) => noComments(t).replace(/^\s*import[^;]*;?$/gm, "");
  const read = (file: string) => fs.readFileSync(path.join(src, file), "utf-8");

  it.each(FILES)("%s uses the type scale, tokens and borders only", (file) => {
    const text = read(file);
    expect(text).not.toMatch(/text-(sm|xs)\b|text-\[\d+px\]/);
    expect(text).not.toMatch(SHADOW);
    expect(text).not.toContain("outline-none");
  });

  it.each(FILES)("%s reads no organisation from the address, and says none of the banned words", (file) => {
    const text = read(file);
    expect(noComments(text)).not.toMatch(TENANCY);
    expect(noComments(text)).not.toMatch(ORG_FROM_URL);
    expect(noImports(text)).not.toMatch(JARGON);
  });

  it("the scans are able to fail: a planted word is found, a comment is not", () => {
    expect(noImports("const x = 'a template';")).toMatch(JARGON);
    expect(noImports("// template\nconst x = 1;")).not.toMatch(JARGON);
    expect(noComments("const org = useParams().organizationId;")).toMatch(ORG_FROM_URL);
    expect(noComments("const { siteId } = useParams();\nconst q = support?.organizationId;")).not.toMatch(ORG_FROM_URL);
  });

  it("the files a browser file imports hold no server code: the site types stay out of the client", () => {
    // `@/site-types` reaches the API with the session (next/headers), so only types may come from it, and `site-nav` is for server files.
    for (const file of ["components/customer/site-pages.ts", "components/customer/customer-sidebar.tsx", "components/customer/customer-breadcrumb.tsx", "components/customer/account-switcher.tsx"]) {
      const text = read(file);
      expect(text, file).not.toMatch(/^import (?!type\b)[^;]*from "@\/site-types"/m);
      expect(text, file).not.toMatch(/from "\.\/site-nav"|customer\/site-nav"/);
    }
  });
});
