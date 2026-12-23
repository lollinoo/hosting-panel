// The Ctrl K search (DESIGN.md, "The shell", "Search"): the pure index (what is found, how it ranks, what a record may carry),
// the dialog's parts, the trigger of each role, and the provider that holds them. The placement of the triggers in the two
// layouts is pinned where those layouts are rendered (shell-frame.test.ts and customer-nav.test.ts).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminAppStacksDto, AdminSitesListDto, AdminUserDto } from "@hosting-panel/contracts";
import type { AppLink } from "@/components/app-stacks/app-stack-view";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FIELD_FOCUS, FOCUS_RING } from "@/components/ui/focus";
import { keyToInput } from "@/lib/terminal-session";
import { format, type Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/admin/health" }));

import { AdminSearchProvider } from "@/components/layout/admin-search";
import { CustomerSearchProvider } from "@/components/customer/customer-search";
import {
  adminAppStackItems,
  adminPageItems,
  adminSearchRecords,
  byGroup,
  customerSearchItems,
  isSearchShortcut,
  loadAdminRecords,
  nextActive,
  normalise,
  rankItems,
  rankResult,
  RESULT_LIMIT,
  type SearchItem,
  type SearchRecords,
} from "@/components/layout/search-index";
import { optionId, SearchPanel, SearchProvider, SearchTrigger, searchShortcutHandler, useSearch } from "@/components/layout/search";
import { adminNavGroups } from "@/components/layout/sidebar-nav";
import { TARGET_EVENT } from "@/components/layout/target-row";

const SRC = path.resolve(__dirname, "../src");
const source = (file: string) => fs.readFileSync(path.join(SRC, file), "utf-8");

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
const TEXT_SIZE = /(?<![\w-])text-(?:xs|sm|base|lg|[2-9]?xl|\[\d[^\]]*\])(?![\w-])/;
const NS = "NOT-SHOWN";
/** A field a record must never copy: it holds the sentinel, and a number or a flag is cast to carry it. */
const ns = <T>(): T => NS as unknown as T;

const unescape = (value: string) => value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const html = (m: Messages, node: ReactNode) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));

const item = (id: string, label: string, group: SearchItem["group"], detail: string | null = null): SearchItem => ({ id, label, detail, href: `/x/${id}`, group });
const attrsOf = (tag: string): Record<string, string> => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((x) => [x[1]!, x[2]!]));
const tagsWith = (markup: string, attr: string) => [...markup.matchAll(new RegExp(`<[a-z]+ [^>]*${attr}[^>]*>`, "g"))].map((x) => x[0]);
const classesOfTag = (tag: string) => (attrsOf(tag).class ?? "").split(/\s+/);
/** The classes of the `span` that holds exactly `text`. */
const spanClasses = (markup: string, text: string) => {
  const found = new RegExp(`<span class="([^"]*)">${text}</span>`).exec(markup);
  expect(found, text).not.toBeNull();
  return found![1]!.split(/\s+/);
};
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("normalise", () => {
  it("drops accents and case, and keeps the spaces", () => {
    expect(normalise("Città  Èlite")).toBe("citta  elite");
    expect(normalise("")).toBe("");
  });
});

describe("rankItems", () => {
  const backups = item("p1", "Backups", "pages");
  const shop = item("a1", "Shop Example", "applications");
  const furniture = item("c1", "Example Furniture", "customers", "owner@example.com");
  const wiki = item("a2", "Wiki", "applications", "example.com");
  const all = [backups, shop, furniture, wiki];

  it("puts a label that starts with the query first, then one that contains it, then a detail that does", () => {
    expect(rankItems(all, "exa")).toEqual([furniture, shop, wiki]);
  });

  it("keeps the input order between equal scores", () => {
    const a = item("1", "Alpha one", "applications");
    const b = item("2", "Alpha two", "customers");
    const c = item("3", "Alpha three", "users");
    expect(rankItems([c, a, b], "alpha")).toEqual([c, a, b]);
    expect(rankItems([a, b, c], "alpha")).toEqual([a, b, c]);
  });

  it("gives only the pages, in input order, for an empty or blank query", () => {
    const pages = [item("p2", "Health", "pages"), backups, item("p3", "Users", "pages")];
    expect(rankItems([shop, ...pages, furniture], "")).toEqual(pages);
    expect(rankItems([shop, ...pages, furniture], "   ")).toEqual(pages);
  });

  it("gives the groups it is told to for a blank query, pages first as they were given, and still never a customer or a user", () => {
    const [p1, p2] = [item("p1", "Home", "pages"), item("p2", "Account", "pages")];
    const [a1, a2] = [item("a1", "Blog", "applications"), item("a2", "Shop", "applications")];
    const rest = [item("c1", "Furniture", "customers"), item("u1", "Maria", "users")];
    expect(rankItems([p1, p2, a1, a2, ...rest], "", 30, ["pages", "applications"])).toEqual([p1, p2, a1, a2]);
    expect(rankItems([p1, p2, a1, a2, ...rest], "  ", 30, ["pages", "applications"])).toEqual([p1, p2, a1, a2]);
    // The cut applies to them as to the pages, and a typed query is not changed by the groups a blank one lists.
    expect(rankItems([p1, p2, a1, a2], "", 3, ["pages", "applications"])).toEqual([p1, p2, a1]);
    expect(rankItems([p1, a1, a2], "shop", 30, ["pages", "applications"])).toEqual([a2]);
    expect(rankItems([p1, p2, a1, a2], "")).toEqual([p1, p2]);
  });

  it("caps the result at the limit, and the pages of a blank query too", () => {
    const many = Array.from({ length: 40 }, (_, i) => item(`a${i}`, `Shop ${i}`, "applications"));
    expect(rankItems(many, "shop")).toHaveLength(30);
    expect(rankItems(many, "shop", 5)).toEqual(many.slice(0, 5));
    const pages = Array.from({ length: 40 }, (_, i) => item(`p${i}`, `Page ${i}`, "pages"));
    expect(rankItems(pages, "", 7)).toEqual(pages.slice(0, 7));
  });

  it("ignores accents and case in both the query and the text, and trims the query", () => {
    const city = item("a3", "Città", "applications");
    expect(rankItems([city], "citta")).toEqual([city]);
    expect(rankItems([city], "  CITTÀ ")).toEqual([city]);
    expect(rankItems([item("a4", "Cafe", "applications")], "café")).toHaveLength(1);
  });

  it("finds nothing for text it does not contain, and takes a null detail as no text", () => {
    expect(rankItems(all, "zzz")).toEqual([]);
    expect(rankItems([backups], "null")).toEqual([]);
  });
});

describe("rankResult", () => {
  const apps = (n: number) => Array.from({ length: n }, (_, i) => item(`a${i}`, `Shop ${i}`, "applications"));

  it("says the list was cut only when more rows matched than the limit allows, and the limit is 30", () => {
    expect(RESULT_LIMIT).toBe(30);
    expect(rankResult(apps(31), "shop")).toMatchObject({ cut: true });
    expect(rankResult(apps(31), "shop").items).toHaveLength(30);
    expect(rankResult(apps(30), "shop")).toMatchObject({ cut: false });
    expect(rankResult(apps(3), "shop")).toMatchObject({ cut: false });
    expect(rankResult(apps(40), "zzz")).toEqual({ items: [], cut: false });
    expect(rankResult(apps(8), "shop", 5)).toMatchObject({ cut: true });
  });

  it("says it for a blank query too, where the groups it lists are more than the limit, and gives the same rows as rankItems", () => {
    const pages = Array.from({ length: 31 }, (_, i) => item(`p${i}`, `Page ${i}`, "pages"));
    expect(rankResult(pages, "")).toMatchObject({ cut: true });
    expect(rankResult([...pages.slice(0, 5), ...apps(26)], "", 30, ["pages", "applications"])).toMatchObject({ cut: true });
    expect(rankResult([...pages.slice(0, 5), ...apps(25)], "", 30, ["pages", "applications"])).toMatchObject({ cut: false });
    // Applications are not what a blank administrator query lists, so they do not make it cut.
    expect(rankResult([...pages.slice(0, 5), ...apps(60)], "")).toMatchObject({ cut: false });
    expect(rankResult(apps(40), "shop").items).toEqual(rankItems(apps(40), "shop"));
  });
});

describe("byGroup", () => {
  it("lists the groups in the order pages, applications, customers, users, and keeps the order inside each", () => {
    const [u, a1, c, p, a2] = [item("u", "U", "users"), item("a1", "A1", "applications"), item("c", "C", "customers"), item("p", "P", "pages"), item("a2", "A2", "applications")];
    expect(byGroup([u, a1, c, p, a2])).toEqual([p, a1, a2, c, u]);
    expect(byGroup([])).toEqual([]);
  });
});

describe("adminSearchRecords", () => {
  const SITE = {
    id: "s1",
    organizationId: ns(),
    hostAllocationId: ns(),
    name: "shop",
    slug: ns(),
    status: ns(),
    phpVersion: ns(),
    siteType: ns(),
    createdAt: ns(),
    updatedAt: ns(),
    primaryDomain: "shop.example.com",
    owner: { organizationId: ns<string>(), name: "Example Furniture" },
    template: ns(),
    retryable: ns(),
  } as AdminSitesListDto["sites"][number];
  const CUSTOMER = {
    organizationId: "org_1",
    name: "Example Furniture",
    ownerEmail: "owner@example.com",
    maxSites: ns(),
    siteCount: ns(),
    maxAppStacks: ns(),
    appStackCount: ns(),
    maxCpuMilli: ns(),
    maxMemoryBytes: ns(),
    usedCpuMilli: ns(),
    usedMemoryBytes: ns(),
  } as AdminSitesListDto["customers"][number];
  const USER = {
    id: "u 1",
    name: "Maria Rossi",
    email: "maria@example.com",
    role: ns(),
    status: ns(),
    totpEnabled: ns(),
    mustChangePassword: ns(),
    lockedUntil: ns(),
    createdAt: ns(),
    organizationId: ns(),
  } as AdminUserDto;
  const list = (sites = [SITE], customers = [CUSTOMER]) => ({ sites, customers, certificateAlerts: [ns()] }) as unknown as AdminSitesListDto;

  it("makes a site an application: its name, its main address, and the site's own page", () => {
    expect(adminSearchRecords(list(), [])[0]).toEqual({
      id: "site:s1",
      label: "shop",
      detail: "shop.example.com",
      href: "/admin/sites/s1/domains",
      group: "applications",
    });
  });

  it("falls back to the owner's name for a site with no address, and to nothing for a site with neither", () => {
    expect(adminSearchRecords(list([{ ...SITE, primaryDomain: null }]), [])[0]!.detail).toBe("Example Furniture");
    const platform = adminSearchRecords(list([{ ...SITE, primaryDomain: null, owner: null }]), [])[0]!;
    expect(platform.detail).toBeNull();
    expect(platform.label).toBe("shop");
    // The row of such a record shows only its label.
    const row = html(en, createElement(SearchPanel, panelProps({ items: [platform], active: 0 })));
    expect(row).toContain(">shop</span>");
    expect(row).not.toContain("text-caption");
  });

  it("makes a customer a row anchor of the customers table, by the customer's name and e-mail", () => {
    expect(adminSearchRecords(list([]), [])[0]).toEqual({
      id: "customer:org_1",
      label: "Example Furniture",
      detail: "owner@example.com",
      href: "/admin/sites#customer-org_1",
      group: "customers",
    });
  });

  it("makes a person a row anchor of the users table, with the id written for an address", () => {
    expect(adminSearchRecords(list([], []), [USER])[0]).toEqual({
      id: "user:u 1",
      label: "Maria Rossi",
      detail: "maria@example.com",
      href: "/admin/users#user-u%201",
      group: "users",
    });
  });

  it("encodes every id that goes into an address", () => {
    const [site, customer] = adminSearchRecords(list([{ ...SITE, id: "a/b?c" }], [{ ...CUSTOMER, organizationId: "o#1" }]), []);
    expect(site!.href).toBe("/admin/sites/a%2Fb%3Fc/domains");
    expect(customer!.href).toBe("/admin/sites#customer-o%231");
  });

  it("lists the sites, then the customers, then the people", () => {
    expect(adminSearchRecords(list(), [USER]).map((r) => r.group)).toEqual(["applications", "customers", "users"]);
  });

  it("carries only id, label, detail, href and group, and nothing of any other field", () => {
    const records = adminSearchRecords(list(), [USER]);
    expect(records).toHaveLength(3);
    for (const r of records) expect(Object.keys(r)).toEqual(["id", "label", "detail", "href", "group"]);
    expect(JSON.stringify(records)).not.toContain(NS);
  });
});

describe("adminAppStackItems", () => {
  const STACK = {
    id: "st 1",
    name: "Wiki",
    organizationName: "Example Furniture",
    templateId: NS,
    templateName: NS,
    versionNumber: ns(),
    status: ns(),
    primaryHostname: NS,
    olderSettings: ns(),
  } as AdminAppStacksDto["stacks"][number];
  const ok = (stacks = [STACK], truncated = false) => ({ ok: true as const, data: { stacks, truncated } as AdminAppStacksDto });

  it("makes a stack an application: its name, its customer's name and the administrator's page of it", () => {
    expect(adminAppStackItems(ok())).toEqual({
      items: [{ id: "app:st 1", label: "Wiki", detail: "Example Furniture", href: "/admin/apps/st%201", group: "applications" }],
      failed: false,
    });
  });

  it("carries only id, label, detail, href and group, and nothing of any other field", () => {
    const result = adminAppStackItems(ok());
    for (const r of result.items) expect(Object.keys(r)).toEqual(["id", "label", "detail", "href", "group"]);
    expect(JSON.stringify(result)).not.toContain(NS);
  });

  it("takes the stacks given when the list is cut short, and does not call that a failure", () => {
    const stacks = Array.from({ length: 200 }, (_, i) => ({ ...STACK, id: `st_${i}` }));
    const result = adminAppStackItems(ok(stacks, true));
    expect(result.items).toHaveLength(200);
    expect(result.failed).toBe(false);
  });

  it("leaves a server without application stacks out quietly, and reports any other failure", () => {
    expect(adminAppStackItems({ ok: false, code: "NOT_SUPPORTED" })).toEqual({ items: [], failed: false });
    expect(adminAppStackItems({ ok: false, code: "INTERNAL" })).toEqual({ items: [], failed: true });
    expect(adminAppStackItems({ ok: false })).toEqual({ items: [], failed: true });
  });
});

describe("adminPageItems", () => {
  const items = adminPageItems(en, adminNavGroups(false));

  it("lists the fourteen pages and the account page, all of the group pages", () => {
    expect(items).toHaveLength(15);
    expect(items.every((i) => i.group === "pages")).toBe(true);
    expect(items.map((i) => i.href)).toEqual([...adminNavGroups(false).flatMap((g) => g.items.map((x) => x.href)), "/account"]);
    expect(items.map((i) => i.href)).not.toContain("/admin/registry-logins");
  });

  it("finds the Branding page by its name, in both languages, as a page of the panel group", () => {
    for (const [m, label] of [[en, "Branding"], [itMsgs, "Marchio"]] as const) {
      const row = adminPageItems(m, adminNavGroups(false)).find((i) => i.href === "/admin/branding")!;
      expect(row.label).toBe(label);
      expect(row.detail).toBe(m.admin.nav.groups.panel);
    }
  });

  it("says the group of each page as its detail, and nothing for Health and Account", () => {
    const by = (label: string) => items.find((i) => i.label === label)!;
    expect(by(en.admin.nav.health).detail).toBeNull();
    expect(by(en.shell.account).detail).toBeNull();
    expect(by(en.admin.nav.server).detail).toBe(en.admin.nav.groups.hosting);
    expect(by(en.admin.nav.firewall).detail).toBe(en.admin.nav.groups.traffic);
    expect(by(en.admin.nav.updates).detail).toBe(en.admin.nav.groups.panel);
    expect(by(en.admin.nav.branding).detail).toBe(en.admin.nav.groups.panel);
    expect(by(en.admin.nav.sites).label).toBe("Applications");
  });

  it("adds the registry logins where application templates are on, and speaks the language it is given", () => {
    const withTemplates = adminPageItems(en, adminNavGroups(true));
    expect(withTemplates).toHaveLength(16);
    expect(withTemplates.map((i) => i.href)).toContain("/admin/registry-logins");
    expect(adminPageItems(itMsgs, adminNavGroups(false)).map((i) => i.label)).toContain(itMsgs.admin.nav.health);
  });

  it("gives every page an id of its own", () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });
});

describe("customerSearchItems", () => {
  const apps: AppLink[] = [
    { kind: "site", id: "s1", name: "Blog", label: "WordPress" },
    { kind: "stack", id: "k 1", name: "Notes board", label: "Notes" },
    { kind: "site", id: "s2", name: "Old", label: null },
  ];
  const items = customerSearchItems(en, apps);

  it("lists the customer's pages, then one application per entry of the list the layout read", () => {
    expect(items.slice(0, 4)).toEqual([
      { id: "page:/apps", label: en.shell.yourSites, detail: null, href: "/apps", group: "pages" },
      { id: "page:/apps/new", label: en.shell.newSite, detail: null, href: "/apps/new", group: "pages" },
      { id: "page:/account/notifications", label: en.shell.notifications, detail: null, href: "/account/notifications", group: "pages" },
      { id: "page:/account", label: en.shell.account, detail: null, href: "/account", group: "pages" },
    ]);
    expect(items.slice(4, 7)).toEqual([
      { id: "app:site:s1", label: "Blog", detail: "WordPress", href: "/sites/s1", group: "applications" },
      { id: "app:stack:k 1", label: "Notes board", detail: "Notes", href: "/apps/k%201", group: "applications" },
      { id: "app:site:s2", label: "Old", detail: null, href: "/sites/s2", group: "applications" },
    ]);
  });

  it("finds each page of an application that is a stack by its name, under the application, and not on an empty query", () => {
    const pages = items.slice(7);
    expect(pages.map((i) => [i.label, i.detail, i.href])).toEqual([
      ["Web addresses", "Notes board", "/apps/k%201/domains"],
      ["Data and backups", "Notes board", "/apps/k%201/data"],
      ["Tasks", "Notes board", "/apps/k%201/tasks"],
      ["Settings", "Notes board", "/apps/k%201/settings"],
      ["Logs", "Notes board", "/apps/k%201/logs"],
    ]);
    expect(rankItems(items, "backups").map((i) => i.href)).toEqual(["/apps/k%201/data"]);
    expect(rankItems(items, "notes board").map((i) => i.href)).toContain("/apps/k%201/logs");
    expect(rankItems(items, "", 30, ["pages", "applications"]).map((i) => i.href)).toEqual(
      ["/apps", "/apps/new", "/account/notifications", "/account", "/sites/s1", "/apps/k%201", "/sites/s2"],
    );
  });

  it("finds each available site page only for typed searches and keeps unmanaged sites at overview", () => {
    const siteNav = {
      s1: { managed: true, typeTabs: [{ key: "wordpress", path: "wordpress" }] },
      s2: { managed: false, typeTabs: [] },
    } as const;
    const rows = customerSearchItems(en, apps, { siteNav });
    expect(rows.filter((i) => i.listed === false && i.href.startsWith("/sites")).map((i) => [i.label, i.detail, i.href])).toEqual(
      (["wordpress", "domains", "files", "database", "backups", "logs"] as const)
        .map((key) => [en.site.tabs[key], "Blog", `/sites/s1/${key}`]),
    );
    expect(rankItems(rows, "backups").map((i) => i.href)).toEqual(["/sites/s1/backups", "/apps/k%201/data"]);
    expect(rankItems(rows, "blog backups").map((i) => i.href)).toEqual(["/sites/s1/backups"]);
    expect(rankItems(rows, "", 30, ["pages", "applications"])).toEqual(rankItems(items, "", 30, ["pages", "applications"]));
    const limited = customerSearchItems(itMsgs, apps, { siteNav: { s1: { managed: true, typeTabs: [] } } });
    expect(limited.some((i) => i.href === "/sites/s1/wordpress")).toBe(false);
    expect(limited.find((i) => i.href === "/sites/s1/files")?.label).toBe(itMsgs.site.tabs.files);
  });

  it("finds nothing of an administrator's, and no page or word the customer's own sidebar does not have", () => {
    expect(JSON.stringify(items)).not.toContain("/admin");
    expect(items.every((i) => i.group === "pages" || i.group === "applications")).toBe(true);
  });

  it("leaves the notifications page out where the sidebar leaves it out (a support visit)", () => {
    const visit = customerSearchItems(en, apps, { notifications: false });
    expect(visit.map((i) => i.href)).not.toContain("/account/notifications");
    expect(visit).toHaveLength(items.length - 1);
  });

  it("names the list «Applications» in a support visit, as the sidebar and the path do, and «Your applications» otherwise", () => {
    const label = (m: Messages, visit?: boolean) => customerSearchItems(m, apps, { visit })[0]!;
    expect(label(en, true)).toEqual({ id: "page:/apps", label: en.apps.nav, detail: null, href: "/apps", group: "pages" });
    expect(label(en, false).label).toBe(en.shell.yourSites);
    expect(label(en).label).toBe(en.shell.yourSites);
    expect(label(itMsgs, true).label).toBe(itMsgs.apps.nav);
    expect(label(itMsgs, false).label).toBe(itMsgs.shell.yourSites);
    // Only that row is renamed: the same rows, in the same order, with the same addresses.
    expect(customerSearchItems(en, apps, { visit: true }).map((i) => i.href)).toEqual(items.map((i) => i.href));
  });

  it("is empty of applications when there are none, and speaks the language it is given", () => {
    expect(customerSearchItems(en, [])).toHaveLength(4);
    expect(customerSearchItems(itMsgs, []).map((i) => i.label)).toContain(itMsgs.shell.yourSites);
  });
});

describe("isSearchShortcut", () => {
  const e = (over: Record<string, unknown> = {}) => ({
    key: "k",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    ...over,
  });

  it.each([
    ["Ctrl+k", e(), true],
    ["Cmd+k", e({ ctrlKey: false, metaKey: true }), true],
    ["Ctrl+K (caps lock)", e({ key: "K" }), true],
    ["Alt+Ctrl+k", e({ altKey: true }), false],
    ["Ctrl+Shift+k", e({ shiftKey: true, key: "K" }), false],
    ["a held key", e({ repeat: true }), false],
    ["a key of an input method", e({ isComposing: true }), false],
    ["a key another component took", e({ defaultPrevented: true }), false],
    ["plain k", e({ ctrlKey: false }), false],
    ["Ctrl+j", e({ key: "j" }), false],
  ])("%s → %s", (_name, event, expected) => {
    expect(isSearchShortcut(event)).toBe(expected);
  });
});

describe("searchShortcutHandler", () => {
  const event = (over: Record<string, unknown> = {}) =>
    ({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, defaultPrevented: false, preventDefault: vi.fn(), ...over }) as unknown as KeyboardEvent;

  it("on a match keeps the browser from using the key and opens the search once", () => {
    const open = vi.fn();
    const e = event();
    searchShortcutHandler(open)(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("on anything else calls neither", () => {
    const open = vi.fn();
    for (const over of [{ key: "j" }, { ctrlKey: false }, { defaultPrevented: true }, { repeat: true }]) {
      const e = event(over);
      searchShortcutHandler(open)(e);
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
    expect(open).not.toHaveBeenCalled();
  });
});

describe("the terminal claims no Ctrl K", () => {
  it("keyToInput sends nothing for it, so the search can have the key", () => {
    expect(keyToInput({ key: "k", ctrlKey: true, altKey: false, metaKey: false }, "ls", false)).toBeNull();
  });
});

describe("nextActive", () => {
  it("moves down and up, around the ends", () => {
    expect(nextActive(0, "ArrowDown", 3)).toBe(1);
    expect(nextActive(2, "ArrowDown", 3)).toBe(0);
    expect(nextActive(0, "ArrowUp", 3)).toBe(2);
    expect(nextActive(2, "ArrowUp", 3)).toBe(1);
  });

  it("goes to the first and to the last on Home and End, and keeps the row on any other key", () => {
    expect(nextActive(1, "Home", 3)).toBe(0);
    expect(nextActive(1, "End", 3)).toBe(2);
    expect(nextActive(1, "x", 3)).toBe(1);
  });

  it("is -1 for any key when there is nothing to move to", () => {
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "x"]) expect(nextActive(0, key, 0), key).toBe(-1);
  });

  it("brings a row that no longer exists back into the list", () => {
    expect(nextActive(5, "x", 3)).toBe(2);
    expect(nextActive(-1, "ArrowDown", 3)).toBe(0);
    expect(nextActive(-1, "ArrowUp", 3)).toBe(2);
  });
});

describe("loadAdminRecords", () => {
  const SITE = { id: "s1", name: "shop", primaryDomain: "shop.example.com", owner: { organizationId: "org_1", name: "Example Furniture" } };
  const LIST = { sites: [SITE], customers: [{ organizationId: "org_1", name: "Example Furniture", ownerEmail: "owner@example.com" }], certificateAlerts: [] };
  const USERS = [{ id: "u1", name: "Maria Rossi", email: "maria@example.com" }];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetcher = (answers: Record<string, () => Response | Promise<Response>> = {}) =>
    vi.fn(async (url: string | URL | Request) => {
      const make = answers[String(url)];
      if (make) return make();
      return String(url) === "/api/admin/sites" ? reply({ data: LIST }) : reply({ data: USERS });
    });
  const run = (f: ReturnType<typeof fetcher>) => loadAdminRecords(f as unknown as typeof fetch);

  it("reads the two admin lists with GET, and sends no CSRF header", async () => {
    const f = fetcher();
    await run(f);
    expect(f.mock.calls.map(([url]) => String(url)).sort()).toEqual(["/api/admin/sites", "/api/admin/users"]);
    for (const [, init] of f.mock.calls as unknown as [unknown, RequestInit | undefined][]) {
      expect(init?.method ?? "GET").toBe("GET");
      expect(JSON.stringify(init ?? {}).toLowerCase()).not.toContain("csrf");
      expect(init?.body).toBeUndefined();
    }
  });

  it("holds the three groups when both answer, and does not fail", async () => {
    const result = await run(fetcher());
    expect(result.failed).toBe(false);
    expect([...new Set(result.items.map((i) => i.group))]).toEqual(["applications", "customers", "users"]);
    expect(result.items.map((i) => i.id)).toEqual(["site:s1", "customer:org_1", "user:u1"]);
  });

  it("keeps the sites and the customers when the people cannot be read, and says it failed", async () => {
    const result = await run(fetcher({ "/api/admin/users": () => reply({}, 500) }));
    expect(result.failed).toBe(true);
    expect(result.items.map((i) => i.group)).toEqual(["applications", "customers"]);
  });

  it("keeps the people when the sites cannot be read, and says it failed", async () => {
    const result = await run(fetcher({ "/api/admin/sites": () => reply({}, 403) }));
    expect(result.failed).toBe(true);
    expect(result.items.map((i) => i.group)).toEqual(["users"]);
  });

  it("fails, with nothing, when the fetcher throws", async () => {
    const result = await loadAdminRecords((() => Promise.reject(new TypeError("network"))) as unknown as typeof fetch);
    expect(result).toEqual({ items: [], failed: true });
  });

  it("fails on an answer that is not what was asked for, and keeps what it can read", async () => {
    const result = await run(fetcher({ "/api/admin/sites": () => reply({ data: { sites: "no" } }), "/api/admin/users": () => new Response("<html>", { status: 200 }) }));
    expect(result).toEqual({ items: [], failed: true });
  });
});

/** The props of a `SearchPanel`, three rows with the second one active. */
function panelProps(over: Record<string, unknown> = {}) {
  return {
    items: [item("p1", "Backups", "pages", "Services"), item("a1", "Shop Example", "applications", "shop.example.com"), item("c1", "Example Furniture", "customers", "owner@example.com")],
    query: "",
    active: 1,
    loading: false,
    failed: false,
    listId: "list-1",
    onQuery: vi.fn(),
    onKey: vi.fn(),
    onPick: vi.fn(),
    onHover: vi.fn(),
    ...over,
  } as Parameters<typeof SearchPanel>[0];
}

describe("SearchPanel", () => {
  type PanelProps = Parameters<typeof SearchPanel>[0];
  const mountPanel = (over: Record<string, unknown> = {}, m: Messages = en) => mountWithHooks(SearchPanel as (p: PanelProps) => ReactNode, panelProps(over), m);
  /** The panel once its first effect has run, which is what a person has a moment after the dialog opens. */
  const panel = (over: Record<string, unknown> = {}, m: Messages = en) => {
    const mounted = mountPanel(over, m);
    mounted.render();
    return html(m, mounted.tree);
  };
  const inputTag = (h: string) => /<input [^>]*>/.exec(h)![0];
  const listboxTag = (h: string) => /<div [^>]*role="listbox"[^>]*>/.exec(h)![0];

  it("is a combobox over a listbox, with the active row named by aria-activedescendant", () => {
    const h = panel();
    const input = attrsOf(inputTag(h));
    const listbox = attrsOf(listboxTag(h));
    const options = tagsWith(h, 'role="option"').map(attrsOf);
    expect(input.role).toBe("combobox");
    expect(input["aria-expanded"]).toBe("true");
    expect(input["aria-autocomplete"]).toBe("list");
    expect(input["aria-controls"]).toBe(listbox.id);
    expect(listbox.id).toBe("list-1");
    expect(options).toHaveLength(3);
    expect(input["aria-activedescendant"]).toBe(options[1]!.id);
    expect(new Set(options.map((o) => o.id)).size).toBe(3);
    expect(input["aria-label"]).toBe(en.shell.search.label);
    expect(input.placeholder).toBe(en.shell.search.placeholder);
  });

  it("has the focus recipe of a field, and room on the right for the dialog's close button", () => {
    const classes = classesOfTag(inputTag(panel()));
    for (const c of FIELD_FOCUS.split(/\s+/)) expect(classes).toContain(c);
    for (const c of ["h-11", "w-full", "border-b", "bg-transparent", "pl-4", "pr-12"]) expect(classes).toContain(c);
    expect(classes).not.toContain("outline-none");
  });

  it("is 16 px on a phone and text-body from md, so iOS does not zoom into the field (as the input and the textarea are)", () => {
    const classes = classesOfTag(inputTag(panel()));
    expect(classes).toContain("text-base");
    expect(classes).toContain("md:text-body");
    expect(classes).not.toContain("text-body");
  });

  it("groups the rows under their names, in the order pages, applications, customers, users", () => {
    const items = [item("u1", "Maria", "users"), item("c1", "Acme", "customers"), item("a1", "Shop", "applications"), item("p1", "Backups", "pages")];
    const h = panel({ items: byGroup(items), active: 0 });
    const groups = tagsWith(h, 'role="group"').map((t) => attrsOf(t)["aria-label"]);
    expect(groups).toEqual([en.shell.search.groups.pages, en.shell.search.groups.applications, en.shell.search.groups.customers, en.shell.search.groups.users]);
    expect(groups).toEqual(["Pages", "Applications", "Customers", "Users"]);
    expect(h.indexOf('role="listbox"')).toBeLessThan(h.indexOf('role="group"'));
    // The group's name is also on screen, for people who see, and hidden from those who hear it already.
    expect(h).toMatch(/<div aria-hidden="true" class="[^"]*\btext-label\b[^"]*\btext-muted-2\b[^"]*">Pages<\/div>/);
  });

  it("names the groups in Italian when it is given the Italian messages", () => {
    const h = panel({}, itMsgs);
    expect(tagsWith(h, 'role="group"').map((t) => attrsOf(t)["aria-label"])).toEqual([itMsgs.shell.search.groups.pages, itMsgs.shell.search.groups.applications, itMsgs.shell.search.groups.customers]);
  });

  it("marks exactly one row as selected, the active one", () => {
    const h = panel();
    expect(h.match(/aria-selected="true"/g)).toHaveLength(1);
    const options = tagsWith(h, 'role="option"').map(attrsOf);
    expect(options.map((o) => o["aria-selected"])).toEqual(["false", "true", "false"]);
    expect(h.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(panel({ active: -1 }).match(/aria-selected="true"/g)).toBeNull();
    expect(attrsOf(inputTag(panel({ active: -1 })))["aria-activedescendant"]).toBeUndefined();
  });

  it("draws a row's label and detail so a long one is cut, not wrapped", () => {
    const h = panel();
    for (const label of ["Backups", "Shop Example", "Example Furniture"]) expect(spanClasses(h, label)).toContain("truncate");
    for (const detail of ["Services", "shop.example.com", "owner@example.com"]) {
      expect(spanClasses(h, detail)).toEqual(expect.arrayContaining(["text-caption", "text-muted-2", "truncate"]));
    }
    const row = classesOfTag(tagsWith(h, 'role="option"')[0]!);
    for (const c of ["flex", "h-9", "cursor-pointer", "items-center", "gap-3", "rounded-md", "px-3", "text-body", "aria-selected:bg-hover"]) expect(row).toContain(c);
  });

  // One live region, `sr-only`, mounted in every state: a region inserted with its text already in it is often not announced
  // (WCAG 4.1.3), so the text changes inside a region that stays. The visible lines are plain text, hidden from assistive
  // technology, so nothing is read twice and nothing is a second live region.
  const statusOf = (h: string) => {
    const found = [...h.matchAll(/<div ([^>]*role="status"[^>]*)>([^<]*)<\/div>/g)];
    expect(found, "one role=status, in every state").toHaveLength(1);
    expect(h.match(/role="status"/g)).toHaveLength(1);
    return { classes: (attrsOf(`<div ${found[0]![1]}>`).class ?? "").split(/\s+/), text: found[0]![2]! };
  };

  it("says Loading when it loads, in its one status region, and lists the rows it has", () => {
    const h = panel({ loading: true });
    const status = statusOf(h);
    expect(status.text).toBe(en.shell.search.loading);
    expect(status.classes).toContain("sr-only");
    expect(h).toMatch(new RegExp(`<div [^>]*aria-hidden="true"[^>]*>${en.shell.search.loading}</div>`));
    expect(h).toContain("Backups");
    expect(h).not.toContain(en.shell.search.empty);
  });

  it("mounts the status region empty and fills it in the first effect, so a list that is loading, empty or cut from its first render is still announced", () => {
    for (const over of [{ loading: true }, { cut: true }, { items: [], active: -1 }]) {
      const mounted = mountPanel(over);
      expect(statusOf(html(en, mounted.tree)).text, `first render ${JSON.stringify(over)}`).toBe("");
      mounted.render();
      expect(statusOf(html(en, mounted.tree)).text, `after the effect ${JSON.stringify(over)}`).not.toBe("");
      mounted.unmount();
    }
  });

  it("writes the region empty in the markup the server writes, where no effect runs, and keeps the one region", () => {
    const h = html(en, createElement(SearchPanel, panelProps({ cut: true })));
    expect(statusOf(h).text).toBe("");
    expect(statusOf(h).classes).toContain("sr-only");
    // The visible line is plain text for the eye, and is there from the first render.
    expect(h).toContain(format(en.shell.search.capNote, { count: 30 }));
  });

  it("changes the text of the same region afterwards: cut, then loading, then Nothing found", () => {
    const mounted = mountPanel({ cut: true });
    mounted.render();
    const note = format(en.shell.search.capNote, { count: 30 });
    expect(statusOf(html(en, mounted.tree)).text).toBe(note);
    mounted.setProps(panelProps({ cut: true, loading: true }));
    mounted.render();
    expect(statusOf(html(en, mounted.tree)).text).toBe(en.shell.search.loading);
    mounted.setProps(panelProps({ items: [], active: -1 }));
    mounted.render();
    expect(statusOf(html(en, mounted.tree)).text).toBe(en.shell.search.empty);
  });

  it("keeps the status region, empty, while the rows are listed", () => {
    const status = statusOf(panel());
    expect(status.text).toBe("");
    expect(status.classes).toContain("sr-only");
    expect(statusOf(panel({ failed: true })).text).toBe("");
  });

  // The last line of the list when it was cut at 30 rows: it says so and asks for more typing. It is text under the listbox, not
  // a row of it, so the arrow keys and a screen reader's option count never meet it; the live region says it once.
  it("ends a cut list with a muted line that says only the first 30 are shown, and is not an option", () => {
    const h = panel({ cut: true });
    const note = format(en.shell.search.capNote, { count: 30 });
    expect(note).toContain("30");
    // The status region (sr-only) holds the same words first; the visible line is the last one.
    const at = h.lastIndexOf(`>${note}</div>`);
    expect(at, "the visible line").toBeGreaterThan(h.indexOf(`>${note}</div>`));
    const open = h.lastIndexOf("<div ", at);
    const attrs = attrsOf(h.slice(open, at + 1));
    expect(attrs["aria-hidden"]).toBe("true");
    expect(attrs.role).toBeUndefined();
    expect(attrs.class!.split(/\s+/)).toEqual(expect.arrayContaining(["text-caption", "text-muted-2"]));
    expect(h.match(/role="option"/g)).toHaveLength(3);
    // It follows the whole list, so it is the last line, and it is not inside the listbox.
    expect(open).toBeGreaterThan(h.lastIndexOf('role="option"'));
    expect(h.endsWith(`>${note}</div></div>`)).toBe(true);
    const listbox = h.indexOf('role="listbox"');
    const before = h.slice(listbox, open);
    expect(before.match(/<\/div>/g)!.length, "the listbox is closed before the note").toBe(before.match(/<div/g)!.length + 1);
  });

  it("says the cut once to a screen reader: in its one status region, with the visible line hidden from it", () => {
    const h = panel({ cut: true });
    const note = format(en.shell.search.capNote, { count: 30 });
    expect(statusOf(h).text).toBe(note);
    expect(h.split(note)).toHaveLength(3);
    expect(h.match(/role="status"/g)).toHaveLength(1);
    expect(h.match(/role="alert"/g)).toBeNull();
    expect(statusOf(panel({ cut: true, loading: true })).text).toBe(en.shell.search.loading);
    expect(panel({ cut: true, loading: true })).not.toContain(note);
  });

  it("says nothing of a cut for a list that was not, and has no note for no rows", () => {
    expect(panel()).not.toContain(en.shell.search.capNote.slice(0, 12));
    expect(panel({ cut: false })).toBe(panel());
    expect(statusOf(panel({ cut: true, items: [], active: -1 })).text).toBe(en.shell.search.empty);
    expect(panel({ cut: true, items: [], active: -1 })).not.toContain(format(en.shell.search.capNote, { count: 30 }));
  });

  it("writes the note in Italian, with the same count", () => {
    const h = panel({ cut: true }, itMsgs);
    const note = format(itMsgs.shell.search.capNote, { count: 30 });
    expect(note).toContain("30");
    expect(note).not.toBe(format(en.shell.search.capNote, { count: 30 }));
    expect(statusOf(h).text).toBe(note);
  });

  it("says what could not be loaded, as an alert, and still lists the pages", () => {
    const h = panel({ failed: true });
    expect(h).toMatch(new RegExp(`<div [^>]*role="alert"[^>]*>${en.shell.search.recordsError}</div>`));
    expect(h).toContain("Backups");
    expect(panel()).not.toContain('role="alert"');
  });

  it("says Nothing found, in its one status region, when nothing matches", () => {
    const h = panel({ items: [], query: "zzz", active: -1 });
    const status = statusOf(h);
    expect(status.text).toBe(en.shell.search.empty);
    expect(status.classes).toContain("sr-only");
    expect(h).toMatch(new RegExp(`<div [^>]*aria-hidden="true"[^>]*>${en.shell.search.empty}</div>`));
    expect(h).toContain('role="listbox"');
    const busy = panel({ items: [], loading: true, active: -1 });
    expect(statusOf(busy).text).toBe(en.shell.search.loading);
    expect(busy).not.toContain(en.shell.search.empty);
  });

  it("writes its status in Italian too", () => {
    expect(statusOf(panel({ loading: true }, itMsgs)).text).toBe(itMsgs.shell.search.loading);
    expect(statusOf(panel({ items: [], active: -1 }, itMsgs)).text).toBe(itMsgs.shell.search.empty);
  });

  it("shows the query it is given in the input", () => {
    expect(attrsOf(inputTag(panel({ query: "exa" }))).value).toBe("exa");
  });

  it("sends the keys, the typing, the pick and the hover to the provider", () => {
    const props = panelProps();
    const all = els(callHooks(SearchPanel as (p: typeof props) => ReactNode, props, en).tree);
    const input = all.find((x) => x.type === "input")!;
    const options = all.filter((x) => x.props.role === "option");
    (input.props.onChange as (e: unknown) => void)({ target: { value: "ab" } });
    expect(props.onQuery).toHaveBeenCalledWith("ab");
    const key = { key: "ArrowDown" };
    (input.props.onKeyDown as (e: unknown) => void)(key);
    expect(props.onKey).toHaveBeenCalledWith(key);
    (options[2]!.props.onClick as () => void)();
    expect(props.onPick).toHaveBeenCalledWith(props.items[2]);
    (options[0]!.props.onMouseMove as () => void)();
    expect(props.onHover).toHaveBeenCalledWith(0);
    expect(textOf(options[1])).toContain("Shop Example");
  });
});

describe("the dialog at 360 px", () => {
  const text = source("components/layout/search.tsx");
  const tag = /<DialogContent[^>]*>/s.exec(text)![0];

  it("keeps a 16 px margin on each side, sits 12vh from the top, and says there is no description on purpose", () => {
    for (const c of ["w-[calc(100%-2rem)]", "max-w-xl", "top-[12vh]", "translate-y-0", "gap-0", "p-0"]) expect(tag).toContain(c);
    expect(tag).toContain("aria-describedby={undefined}");
  });

  it("grows in place, with no slide: it asks the dialog for the zoom, so no slide-in-from or slide-out-to class reaches it", () => {
    expect(tag).toContain('motion="zoom"');
    expect(tag).not.toMatch(/slide-(?:in|out)/);
  });

  it("has a title for those who cannot see the panel, from the same word as the trigger's name", () => {
    expect(text).toMatch(/<DialogTitle className="sr-only">\{m\.shell\.search\.label\}<\/DialogTitle>/);
  });
});

describe("SearchTrigger", () => {
  const trigger = (variant?: "field" | "compact", m: Messages = en) =>
    html(m, createElement(SearchProvider, { items: [], children: createElement(SearchTrigger, variant ? { variant } : {}) }));

  it.each([undefined, "field", "compact"] as const)("%s: one button that names itself, keeps the keyboard focus ring and shows its shortcut", (variant) => {
    const h = trigger(variant);
    expect(h.match(/<button/g)).toHaveLength(1);
    const button = attrsOf(/<button [^>]*>/.exec(h)![0]);
    expect(button.type).toBe("button");
    expect(button["aria-label"]).toBe(en.shell.search.label);
    expect(button["aria-keyshortcuts"]).toBe("Control+K Meta+K");
    const classes = (button.class ?? "").split(/\s+/);
    for (const c of FOCUS_RING.split(/\s+/)) expect(classes).toContain(c);
    expect(classes).not.toContain("outline-none");
    expect(classes).toEqual(expect.arrayContaining(["border", "border-input", "bg-surface-2", "text-muted-2", "hover:text-foreground", "rounded-md"]));
    expect(h).toMatch(new RegExp(`<span [^>]*aria-hidden="true"[^>]*><kbd [^>]*>${en.shell.search.shortcut}</kbd></span>`));
    expect(h).toContain('aria-hidden="true"');
    expect(en.shell.search.shortcut).toBe("Ctrl K");
  });

  it("the field is the administrator's: full width, 34 px high, and the placeholder is on screen", () => {
    const h = trigger();
    expect(h).toBe(trigger("field"));
    const classes = attrsOf(/<button [^>]*>/.exec(h)![0]).class!.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["flex", "h-8.5", "w-full", "items-center", "gap-2", "px-2.5", "text-body"]));
    expect(h).toContain(`>${en.shell.search.placeholder}</span>`);
    expect(spanClasses(h, en.shell.search.placeholder)).not.toContain("hidden");
    // The chip is the keyboard's: a phone has none, and in the drawer the field is narrow, so both variants hide it below sm.
    expect(h).toMatch(/<span [^>]*class="[^"]*\bml-auto\b[^"]*\bhidden\b[^"]*\bsm:inline-flex\b[^"]*"[^>]*><kbd/);
  });

  it("the compact trigger is the customer's: an icon below sm, a 280 px field from sm, the placeholder and the Kbd hidden on a phone", () => {
    const h = trigger("compact");
    const classes = attrsOf(/<button [^>]*>/.exec(h)![0]).class!.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["inline-flex", "size-8.5", "shrink-0", "justify-center", "sm:w-70", "sm:justify-start", "sm:gap-2", "sm:px-2.5", "border-input", "bg-surface-2"]));
    expect(classes).not.toContain("w-full");
    expect(spanClasses(h, en.shell.search.placeholder)).toEqual(expect.arrayContaining(["hidden", "truncate", "sm:inline"]));
    expect(h).toMatch(/<span [^>]*class="[^"]*\bhidden\b[^"]*\bsm:inline-flex\b[^"]*"[^>]*><kbd/);
    // Its name is the aria-label, so the icon alone is not a nameless button.
    expect(h).toContain(`aria-label="${en.shell.search.label}"`);
  });

  it("takes a className that goes on top of the variant's own, so the administrator's top bar can hide its copy from lg", () => {
    const h = html(en, createElement(SearchProvider, { items: [], children: createElement(SearchTrigger, { variant: "compact", className: "lg:hidden" }) }));
    const classes = attrsOf(/<button [^>]*>/.exec(h)![0]).class!.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["lg:hidden", "inline-flex", "size-8.5", "sm:w-70", "border-input"]));
  });

  it("draws the search icon hidden from assistive technology, and speaks Italian", () => {
    const h = trigger("field", itMsgs);
    const svg = attrsOf(/<svg [^>]*>/.exec(h)![0]);
    expect(svg["aria-hidden"]).toBe("true");
    expect((svg.class ?? "").split(/\s+/)).toEqual(expect.arrayContaining(["size-4", "shrink-0"]));
    expect(h).toContain(`aria-label="${itMsgs.shell.search.label}"`);
    expect(h).toContain(`>${itMsgs.shell.search.placeholder}</span>`);
  });

  it("is a button that does nothing outside a provider, and opens the search inside one", () => {
    let outside: (() => void) | undefined;
    const Probe = () => {
      outside = useSearch().openSearch;
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    expect(outside).toBeTypeOf("function");
    expect(() => outside!()).not.toThrow();
    expect(html(en, createElement(SearchTrigger))).toContain("<button");
    expect(source("components/layout/search.tsx")).toMatch(/onClick=\{\(\) => openSearch\(\)\}/);
  });
});

describe("SearchProvider", () => {
  const win = { addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() };
  type Props = Parameters<typeof SearchProvider>[0];
  const PAGES = [item("p1", "Backups", "pages", "Services"), item("p2", "Health", "pages")];
  const RECORDS = [item("a1", "Shop Example", "applications"), item("c1", "Example Furniture", "customers", "owner@example.com"), item("a2", "Wiki", "applications", "example.com")];
  const press = (over: Record<string, unknown> = {}) =>
    ({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, defaultPrevented: false, preventDefault: vi.fn(), ...over }) as unknown as KeyboardEvent;
  const arrow = (key: string, over: Record<string, unknown> = {}) => ({ key, preventDefault: vi.fn(), nativeEvent: { isComposing: false }, ...over });

  const mount = (over: Partial<Props> = {}) => {
    const props: Props = { items: PAGES, children: createElement("p", null, "CHILD"), ...over };
    const mounted = mountWithHooks(SearchProvider as (p: Props) => ReactNode, props, en);
    const find = (type: unknown) => els(mounted.tree).find((x) => x.type === type)!;
    return {
      ...mounted,
      dialog: () => find(Dialog).props as { open: boolean; onOpenChange: (open: boolean) => void },
      panel: () => find(SearchPanel).props as unknown as Parameters<typeof SearchPanel>[0],
      handler: () => win.addEventListener.mock.calls.at(-1)![1] as (e: KeyboardEvent) => void,
      open() {
        this.handler()(press());
        mounted.render();
      },
      rerender: () => void mounted.render(),
    };
  };

  beforeEach(() => {
    win.addEventListener.mockReset();
    win.removeEventListener.mockReset();
    win.dispatchEvent.mockReset();
    router.push.mockReset();
    vi.stubGlobal("window", win);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("renders its children and a closed dialog, and reads no records before the search is opened", () => {
    const load = vi.fn(async () => ({ items: RECORDS, failed: false }));
    const m = mount({ loadRecords: load });
    expect(textOf(m.tree)).toContain("CHILD");
    expect(m.dialog().open).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it("listens for keydown on the window in the bubble phase, and stops when it goes", () => {
    const m = mount();
    expect(win.addEventListener).toHaveBeenCalledWith("keydown", expect.any(Function));
    const added = win.addEventListener.mock.calls.at(-1)![1];
    m.unmount();
    expect(win.removeEventListener).toHaveBeenCalledWith("keydown", added);
  });

  it("opens on Ctrl K, and keeps the browser from using the key", () => {
    const m = mount();
    const e = press();
    m.handler()(e);
    m.rerender();
    expect(e.preventDefault).toHaveBeenCalled();
    expect(m.dialog().open).toBe(true);
  });

  it("does not open on a key another component took", () => {
    const m = mount();
    m.handler()(press({ defaultPrevented: true }));
    m.rerender();
    expect(m.dialog().open).toBe(false);
  });

  it("reads the records once, at the first open, and shows Loading until they arrive", async () => {
    const load = vi.fn(async () => ({ items: RECORDS, failed: false }));
    const m = mount({ loadRecords: load });
    m.open();
    expect(load).toHaveBeenCalledTimes(1);
    expect(m.panel().loading).toBe(true);
    m.handler()(press());
    expect(load).toHaveBeenCalledTimes(1);
    await settle();
    m.rerender();
    expect(m.panel().loading).toBe(false);
    expect(m.panel().failed).toBe(false);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reads again at the next open after a failure, and says the records failed", async () => {
    const load = vi.fn<() => Promise<SearchRecords>>().mockResolvedValueOnce({ items: [RECORDS[0]!], failed: true }).mockResolvedValueOnce({ items: RECORDS, failed: false });
    const m = mount({ loadRecords: load });
    m.open();
    await settle();
    m.rerender();
    expect(m.panel().failed).toBe(true);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(load).toHaveBeenCalledTimes(2);
    await settle();
    m.rerender();
    expect(m.panel().failed).toBe(false);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reads again at the next open once it was given another loadRecords, and keeps the rows it has while it does", async () => {
    const first = vi.fn(async () => ({ items: [RECORDS[0]!], failed: false }));
    const second = vi.fn(async () => ({ items: RECORDS, failed: false }));
    const m = mount({ loadRecords: first });
    m.open();
    await settle();
    m.rerender();
    m.dialog().onOpenChange(false);
    m.rerender();
    // A refresh of the server layout gives the provider a new function: the records may have changed.
    m.setProps({ items: PAGES, children: createElement("p", null, "CHILD"), loadRecords: second });
    m.rerender();
    expect(second).not.toHaveBeenCalled();
    m.open();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    // The rows of the first read stay in the list while the second runs.
    expect(m.panel().loading).toBe(true);
    m.panel().onQuery("shop");
    m.rerender();
    expect(m.panel().items.map((i) => i.id)).toEqual(["a1"]);
    await settle();
    m.rerender();
    expect(m.panel().loading).toBe(false);
    m.panel().onQuery("example");
    m.rerender();
    expect(m.panel().items.map((i) => i.id)).toEqual(["a1", "a2", "c1"]);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("does not read again for the same loadRecords, whatever else the parent passes anew", async () => {
    const load = vi.fn(async () => ({ items: RECORDS, failed: false }));
    const m = mount({ loadRecords: load });
    m.open();
    await settle();
    m.rerender();
    m.dialog().onOpenChange(false);
    m.rerender();
    m.setProps({ items: [...PAGES], children: createElement("p", null, "CHILD"), loadRecords: load });
    m.rerender();
    m.open();
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not read again after a failure that another read cannot clear, until it is given another loadRecords", async () => {
    const final = { items: [RECORDS[0]!], failed: true, retry: false };
    const load = vi.fn(async (): Promise<SearchRecords> => final);
    const next = vi.fn(async (): Promise<SearchRecords> => ({ items: RECORDS, failed: false }));
    const m = mount({ loadRecords: load });
    m.open();
    await settle();
    m.rerender();
    expect(m.panel().failed).toBe(true);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.open();
    expect(load).toHaveBeenCalledTimes(1);
    expect(m.panel().loading).toBe(false);
    expect(m.panel().failed).toBe(true);
    m.dialog().onOpenChange(false);
    m.rerender();
    m.setProps({ items: PAGES, children: createElement("p", null, "CHILD"), loadRecords: next });
    m.rerender();
    m.open();
    expect(next).toHaveBeenCalledTimes(1);
    await settle();
    m.rerender();
    expect(m.panel().failed).toBe(false);
  });

  describe("with the administrator's records", () => {
    const listsOk = (url: string | URL | Request) =>
      String(url) === "/api/admin/sites" ? new Response(JSON.stringify({ data: { sites: [], customers: [] } })) : new Response(JSON.stringify({ data: [] }));
    const adminLoad = (appStacks: Promise<SearchRecords>) =>
      mountWithHooks(AdminSearchProvider as (p: Parameters<typeof AdminSearchProvider>[0]) => ReactNode, { applicationTemplatesAvailable: false, appStacks, children: null }, en)
        .tree as unknown as { props: Props };
    // The answers of a fetch come from the body stream, which takes turns of the event loop and not only of the microtasks.
    const settleFetch = async () => {
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const reopen = (m: ReturnType<typeof mount>) => {
      m.dialog().onOpenChange(false);
      m.rerender();
      m.open();
    };

    it("does not fetch the two lists again when only the stacks failed: that stands until the stacks are read anew", async () => {
      const f = vi.fn(async (url: string | URL | Request) => listsOk(url));
      vi.stubGlobal("fetch", f);
      const m = mount({ loadRecords: adminLoad(Promise.resolve({ items: [], failed: true })).props.loadRecords });
      m.open();
      await settleFetch();
      m.rerender();
      expect(f).toHaveBeenCalledTimes(2);
      expect(m.panel().failed).toBe(true);
      reopen(m);
      await settleFetch();
      m.rerender();
      expect(f).toHaveBeenCalledTimes(2);
      expect(m.panel().failed).toBe(true);
      expect(m.panel().loading).toBe(false);
    });

    it("fetches the two lists again at the next open when they failed, with the stacks as they were", async () => {
      let reads = 0;
      const f = vi.fn(async (url: string | URL | Request) => (++reads <= 2 ? new Response("{}", { status: 500 }) : listsOk(url)));
      vi.stubGlobal("fetch", f);
      const m = mount({ loadRecords: adminLoad(Promise.resolve({ items: [item("app:st1", "Wiki", "applications")], failed: false })).props.loadRecords });
      m.open();
      await settleFetch();
      m.rerender();
      expect(m.panel().failed).toBe(true);
      reopen(m);
      await settleFetch();
      m.rerender();
      expect(f).toHaveBeenCalledTimes(4);
      expect(m.panel().failed).toBe(false);
      reopen(m);
      expect(f).toHaveBeenCalledTimes(4);
    });

    it("reads everything again after a refresh of the layout, which hands the provider new stacks", async () => {
      const f = vi.fn(async (url: string | URL | Request) => listsOk(url));
      vi.stubGlobal("fetch", f);
      const stacks = () => Promise.resolve({ items: [item("app:st1", "Wiki", "applications")], failed: false });
      const m = mount({ loadRecords: adminLoad(stacks()).props.loadRecords });
      m.open();
      await settleFetch();
      m.rerender();
      expect(f).toHaveBeenCalledTimes(2);
      m.dialog().onOpenChange(false);
      m.rerender();
      m.setProps({ items: PAGES, children: null, loadRecords: adminLoad(stacks()).props.loadRecords });
      m.rerender();
      m.open();
      await settleFetch();
      expect(f).toHaveBeenCalledTimes(4);
    });
  });

  it("takes a read that throws as a failure, with the pages still there", async () => {
    const load = vi.fn(async () => {
      throw new Error("down");
    });
    const m = mount({ loadRecords: load });
    m.open();
    await settle();
    m.rerender();
    expect(m.panel().failed).toBe(true);
    expect(m.panel().loading).toBe(false);
    expect(m.panel().items).toEqual(PAGES);
  });

  it("has no records to read for the customer, and still opens", () => {
    const m = mount();
    m.open();
    expect(m.dialog().open).toBe(true);
    expect(m.panel().loading).toBe(false);
  });

  it("lists the groups it is given for a blank query, and again once the query is cleared", () => {
    const own = [item("a1", "Blog", "applications", "WordPress"), item("a2", "Notes", "applications")];
    const m = mount({ items: [...PAGES, ...own], blankGroups: ["pages", "applications"] });
    m.open();
    expect(m.panel().items).toEqual([...PAGES, ...own]);
    m.panel().onQuery("blo");
    m.rerender();
    expect(m.panel().items).toEqual([own[0]]);
    m.panel().onQuery("");
    m.rerender();
    expect(m.panel().items).toEqual([...PAGES, ...own]);
  });

  it("tells the panel the list was cut only when more than 30 rows matched", () => {
    const many = Array.from({ length: 31 }, (_, i) => item(`a${i}`, `Shop ${i}`, "applications"));
    const m = mount({ items: [...PAGES, ...many] });
    m.open();
    expect(m.panel().cut).toBe(false);
    m.panel().onQuery("shop");
    m.rerender();
    expect(m.panel().items).toHaveLength(30);
    expect(m.panel().cut).toBe(true);
    m.panel().onQuery("shop 3");
    m.rerender();
    expect(m.panel().items.length).toBeLessThan(30);
    expect(m.panel().cut).toBe(false);
    const few = mount({ items: [...PAGES, ...many.slice(0, 30 - PAGES.length)], blankGroups: ["pages", "applications"] });
    few.open();
    expect(few.panel().items).toHaveLength(30);
    expect(few.panel().cut).toBe(false);
  });

  it("shows only the pages for a blank query, and ranks pages and records for a typed one, grouped", async () => {
    const m = mount({ loadRecords: async () => ({ items: RECORDS, failed: false }) });
    m.open();
    await settle();
    m.rerender();
    expect(m.panel().items).toEqual(PAGES);
    m.panel().onQuery("exa");
    m.rerender();
    expect(m.panel().query).toBe("exa");
    // Example Furniture ranks first, but its group comes after the applications.
    expect(m.panel().items.map((i) => i.label)).toEqual(["Shop Example", "Wiki", "Example Furniture"]);
    m.panel().onQuery("zzz");
    m.rerender();
    expect(m.panel().items).toEqual([]);
  });

  it("moves the active row with the arrows, Home and End, and puts it back on the first row after typing", () => {
    const m = mount();
    m.open();
    expect(m.panel().active).toBe(0);
    const down = arrow("ArrowDown");
    m.panel().onKey(down as never);
    m.rerender();
    expect(down.preventDefault).toHaveBeenCalled();
    expect(m.panel().active).toBe(1);
    m.panel().onKey(arrow("ArrowDown") as never);
    m.rerender();
    expect(m.panel().active).toBe(0);
    m.panel().onKey(arrow("ArrowUp") as never);
    m.rerender();
    expect(m.panel().active).toBe(1);
    m.panel().onKey(arrow("Home") as never);
    m.rerender();
    expect(m.panel().active).toBe(0);
    m.panel().onKey(arrow("End") as never);
    m.rerender();
    expect(m.panel().active).toBe(1);
    m.panel().onQuery("b");
    m.rerender();
    expect(m.panel().active).toBe(0);
    m.panel().onHover(0);
    m.rerender();
    expect(m.panel().active).toBe(0);
  });

  it("opens the active row on Enter: it goes there and closes", () => {
    const m = mount();
    m.open();
    m.panel().onKey(arrow("ArrowDown") as never);
    m.rerender();
    const enter = arrow("Enter");
    m.panel().onKey(enter as never);
    m.rerender();
    expect(enter.preventDefault).toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(PAGES[1]!.href);
    expect(m.dialog().open).toBe(false);
  });

  it("opens a row on a click or a tap, and the row the pointer is over becomes the active one", () => {
    const m = mount();
    m.open();
    m.panel().onHover(1);
    m.rerender();
    expect(m.panel().active).toBe(1);
    m.panel().onPick(PAGES[0]!);
    m.rerender();
    expect(router.push).toHaveBeenCalledWith(PAGES[0]!.href);
    expect(m.dialog().open).toBe(false);
  });

  it("tells the page which row the address names, after it asks for the page: a pick is a pushState entry, so the browser sets no :target", () => {
    const m = mount();
    const withRow = item("u1", "Maria Rossi", "users", "maria@example.com");
    const order: string[] = [];
    router.push.mockImplementation(() => order.push("push"));
    win.dispatchEvent.mockImplementation(() => order.push("announce"));
    m.open();
    m.panel().onPick({ ...withRow, href: "/admin/users#user-u1" });
    m.rerender();
    expect(order).toEqual(["push", "announce"]);
    const event = win.dispatchEvent.mock.calls[0]![0] as CustomEvent<string>;
    expect(event.type).toBe(TARGET_EVENT);
    expect(event.detail).toBe("user-u1");
    // An address without a fragment announces an empty id, so the row that was lit goes out.
    m.open();
    m.panel().onPick(PAGES[0]!);
    expect((win.dispatchEvent.mock.calls[1]![0] as CustomEvent<string>).detail).toBe("");
    router.push.mockReset();
  });

  describe("what a shell hears of a pick", () => {
    const valueOf = (m: ReturnType<typeof mount>) => (els(m.tree)[0]!.props as unknown as { value: { watchPick: (listener: () => void) => () => void } }).value;

    it("calls each listener once for a pick, from a click and from Enter, after the page has been asked for", () => {
      const m = mount();
      const heard: string[] = [];
      const a = vi.fn(() => heard.push(`a after ${router.push.mock.calls.length} push`));
      const b = vi.fn();
      valueOf(m).watchPick(a);
      valueOf(m).watchPick(b);
      m.open();
      m.panel().onPick(PAGES[0]!);
      m.rerender();
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(1);
      expect(heard).toEqual(["a after 1 push"]);
      m.open();
      m.panel().onKey(arrow("Enter") as never);
      expect(a).toHaveBeenCalledTimes(2);
      expect(b).toHaveBeenCalledTimes(2);
    });

    it("does not call a listener when the search opens or closes without a pick", () => {
      const m = mount();
      const listener = vi.fn();
      valueOf(m).watchPick(listener);
      m.open();
      m.panel().onQuery("hea");
      m.rerender();
      m.panel().onKey(arrow("ArrowDown") as never);
      m.panel().onKey(arrow("Enter", { nativeEvent: { isComposing: true } }) as never);
      m.dialog().onOpenChange(false);
      m.rerender();
      m.panel().onQuery("zzz");
      m.rerender();
      m.panel().onKey(arrow("Enter") as never);
      expect(listener).not.toHaveBeenCalled();
    });

    it("stops calling a listener that was removed, and keeps the others", () => {
      const m = mount();
      const gone = vi.fn();
      const kept = vi.fn();
      const stop = valueOf(m).watchPick(gone);
      valueOf(m).watchPick(kept);
      stop();
      m.open();
      m.panel().onPick(PAGES[1]!);
      expect(gone).not.toHaveBeenCalled();
      expect(kept).toHaveBeenCalledTimes(1);
    });

    it("is a function that listens to nothing outside a provider", () => {
      let outside: ((listener: () => void) => () => void) | undefined;
      const Probe = () => {
        outside = useSearch().watchPick;
        return null;
      };
      renderToStaticMarkup(createElement(Probe));
      expect(outside).toBeTypeOf("function");
      expect(() => outside!(() => {})()).not.toThrow();
    });
  });

  it("does nothing on Enter when nothing is found, or while an input method is composing", () => {
    const m = mount();
    m.open();
    m.panel().onKey(arrow("Enter", { nativeEvent: { isComposing: true } }) as never);
    m.rerender();
    expect(router.push).not.toHaveBeenCalled();
    expect(m.dialog().open).toBe(true);
    m.panel().onQuery("zzz");
    m.rerender();
    m.panel().onKey(arrow("Enter") as never);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("starts empty at the next open: the query is forgotten when the dialog closes", () => {
    const m = mount();
    m.open();
    m.panel().onQuery("hea");
    m.rerender();
    m.panel().onKey(arrow("ArrowDown") as never);
    m.dialog().onOpenChange(false);
    m.rerender();
    expect(m.dialog().open).toBe(false);
    m.open();
    expect(m.panel().query).toBe("");
    expect(m.panel().active).toBe(0);
  });

  it("opens from the provider's context too, for the triggers", () => {
    const m = mount();
    const provided = els(m.tree)[0]!;
    const value = (provided.props as unknown as { value: { openSearch: () => void } }).value;
    value.openSearch();
    m.rerender();
    expect(m.dialog().open).toBe(true);
  });

  it("opens through the dialog's own change handler when it is asked to open", () => {
    const m = mount();
    m.dialog().onOpenChange(true);
    m.rerender();
    expect(m.dialog().open).toBe(true);
  });

  it("gives the focus back to what had it before the search, not to the page: the dialog has no trigger to give it to", () => {
    const focus = vi.fn();
    const main = { focus: vi.fn() };
    vi.stubGlobal("document", { activeElement: { focus, isConnected: true }, getElementById: () => main });
    const m = mount();
    m.open();
    const event = { preventDefault: vi.fn() };
    (els(m.tree).find((x) => x.type === DialogContent)!.props.onCloseAutoFocus as (e: unknown) => void)(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(main.focus).not.toHaveBeenCalled();
  });

  it("gives the focus to the page's main when what had it is gone: a pick can close the drawer that held the trigger", () => {
    const focus = vi.fn();
    const main = { focus: vi.fn() };
    const getElementById = vi.fn(() => main);
    vi.stubGlobal("document", { activeElement: { focus, isConnected: false }, getElementById });
    const m = mount();
    m.open();
    const event = { preventDefault: vi.fn() };
    (els(m.tree).find((x) => x.type === DialogContent)!.props.onCloseAutoFocus as (e: unknown) => void)(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(getElementById).toHaveBeenCalledWith("main");
    expect(main.focus).toHaveBeenCalledTimes(1);
  });

  it("gives the focus to the page's main when nothing had it, and fails quietly where there is no main", () => {
    const main = { focus: vi.fn() };
    vi.stubGlobal("document", { activeElement: null, getElementById: () => main });
    const m = mount();
    m.open();
    const close = els(m.tree).find((x) => x.type === DialogContent)!.props.onCloseAutoFocus as (e: unknown) => void;
    close({ preventDefault: vi.fn() });
    expect(main.focus).toHaveBeenCalledTimes(1);
    vi.stubGlobal("document", { activeElement: null, getElementById: () => null });
    const again = mount();
    again.open();
    const closeAgain = els(again.tree).find((x) => x.type === DialogContent)!.props.onCloseAutoFocus as (e: unknown) => void;
    expect(() => closeAgain({ preventDefault: vi.fn() })).not.toThrow();
  });

  it("scrolls the row an arrow key reached into view, and only for a key", () => {
    const scrollIntoView = vi.fn();
    const getElementById = vi.fn(() => ({ scrollIntoView }));
    vi.stubGlobal("document", { activeElement: null, getElementById });
    const m = mount();
    m.open();
    m.panel().onHover(1);
    m.rerender();
    expect(getElementById).not.toHaveBeenCalled();
    m.panel().onKey(arrow("ArrowUp") as never);
    expect(getElementById).toHaveBeenCalledWith(optionId("test-id", 0));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });
});

describe("AdminSearchProvider", () => {
  const stacks = (items: SearchItem[] = [item("app:st1", "Wiki", "applications", "Example Furniture")], failed = false): Promise<SearchRecords> => Promise.resolve({ items, failed });
  const providerOf = (props: Parameters<typeof AdminSearchProvider>[0]) => {
    const m = mountWithHooks(AdminSearchProvider as (p: typeof props) => ReactNode, props, en);
    return m.tree as unknown as { type: unknown; props: Parameters<typeof SearchProvider>[0] };
  };

  afterEach(() => vi.unstubAllGlobals());

  it("is one SearchProvider over the administrator's pages, with the registry logins only where templates are on", () => {
    const off = providerOf({ applicationTemplatesAvailable: false, appStacks: stacks(), children: null });
    expect(off.type).toBe(SearchProvider);
    expect(off.props.items).toEqual(adminPageItems(en, adminNavGroups(false)));
    const on = providerOf({ applicationTemplatesAvailable: true, appStacks: stacks(), children: null });
    expect(on.props.items.map((i) => i.href)).toContain("/admin/registry-logins");
  });

  it("reads the two lists and awaits the stacks only when the records are asked for, the stacks first", async () => {
    const f = vi.fn(async (url: string | URL | Request) =>
      String(url) === "/api/admin/sites"
        ? new Response(JSON.stringify({ data: { sites: [{ id: "s1", name: "shop", primaryDomain: null, owner: null }], customers: [] } }))
        : new Response(JSON.stringify({ data: [] })),
    );
    vi.stubGlobal("fetch", f);
    const { props } = providerOf({ applicationTemplatesAvailable: false, appStacks: stacks(), children: null });
    expect(f).not.toHaveBeenCalled();
    const records = await props.loadRecords!();
    expect(records.failed).toBe(false);
    expect(records.items.map((i) => i.id)).toEqual(["app:st1", "site:s1"]);
  });

  it("is failed when the stacks read failed or the lists did, and keeps what it has", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const a = await providerOf({ applicationTemplatesAvailable: false, appStacks: stacks([], true), children: null }).props.loadRecords!();
    expect(a).toEqual({ items: [], failed: true, retry: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) =>
        String(url) === "/api/admin/sites" ? new Response(JSON.stringify({ data: { sites: [], customers: [] } })) : new Response(JSON.stringify({ data: [] })),
      ),
    );
    const b = await providerOf({ applicationTemplatesAvailable: false, appStacks: stacks([], true), children: null }).props.loadRecords!();
    expect(b.failed).toBe(true);
    // Only the lists can be read again: the stacks are the layout's, fixed until the layout renders anew.
    expect(b.retry).toBe(false);
    expect(a.retry).toBe(true);
    const c = await providerOf({ applicationTemplatesAvailable: false, appStacks: stacks(), children: null }).props.loadRecords!();
    expect(c.failed).toBe(false);
  });

  // In the browser a promise a server component passes down is not a native one: React's Flight client hands over its own
  // chunk, a `Promise.prototype` object whose `then` returns nothing, so `.catch` on it gives `undefined`. Only `then` is
  // trusted here: it settles the way a thenable does and returns nothing.
  const flightLike = (settle: (resolve: (v: SearchRecords) => void, reject: (e: unknown) => void) => void): Promise<SearchRecords> =>
    Object.assign(Object.create(Promise.prototype), {
      then(resolve?: (v: SearchRecords) => void, reject?: (e: unknown) => void) {
        // `catch` inherited from Promise.prototype calls this with no `resolve`; like the real one it skips what is not given.
        settle(resolve ?? (() => {}), reject ?? (() => {}));
      },
    });
  const listsFetch = () =>
    vi.fn(async (url: string | URL | Request) =>
      String(url) === "/api/admin/sites"
        ? new Response(JSON.stringify({ data: { sites: [{ id: "s1", name: "shop", primaryDomain: null, owner: null }], customers: [] } }))
        : new Response(JSON.stringify({ data: [] })),
    );

  it("reads the stacks from a Flight-like thenable, whose then returns nothing, and keeps the lists", async () => {
    vi.stubGlobal("fetch", listsFetch());
    const appStacks = flightLike((resolve) => resolve({ items: [item("app:st1", "Wiki", "applications", "Example Furniture")], failed: false }));
    expect(appStacks.catch(() => null)).toBeUndefined();
    const records = await providerOf({ applicationTemplatesAvailable: false, appStacks, children: null }).props.loadRecords!();
    expect(records.failed).toBe(false);
    expect(records.items.map((i) => i.id)).toEqual(["app:st1", "site:s1"]);
  });

  it("a Flight-like thenable that rejects is a failed stacks read, and the lists stay", async () => {
    vi.stubGlobal("fetch", listsFetch());
    const appStacks = flightLike((_, reject) => reject(new Error("the server read threw")));
    const records = await providerOf({ applicationTemplatesAvailable: false, appStacks, children: null }).props.loadRecords!();
    expect(records.failed).toBe(true);
    expect(records.items.map((i) => i.id)).toEqual(["site:s1"]);
  });
});

describe("CustomerSearchProvider", () => {
  const apps: AppLink[] = [{ kind: "site", id: "s1", name: "Blog", label: "WordPress" }];

  it("is one SearchProvider over the customer's pages and applications, with no records to read", () => {
    const m = mountWithHooks(CustomerSearchProvider as (p: { apps: AppLink[]; children: ReactNode }) => ReactNode, { apps, children: null }, en);
    const tree = m.tree as unknown as { type: unknown; props: Parameters<typeof SearchProvider>[0] };
    expect(tree.type).toBe(SearchProvider);
    expect(tree.props.items).toEqual(customerSearchItems(en, apps));
    expect(tree.props.loadRecords).toBeUndefined();
  });

  it("lists its pages and its own applications for a blank query, where the administrator's lists the pages only", () => {
    const m = mountWithHooks(CustomerSearchProvider as (p: { apps: AppLink[]; children: ReactNode }) => ReactNode, { apps, children: null }, en);
    const tree = m.tree as unknown as { props: Parameters<typeof SearchProvider>[0] };
    expect(tree.props.blankGroups).toEqual(["pages", "applications"]);
    const admin = mountWithHooks(AdminSearchProvider as (p: Parameters<typeof AdminSearchProvider>[0]) => ReactNode, { applicationTemplatesAvailable: false, appStacks: Promise.resolve({ items: [], failed: false }), children: null }, en);
    expect((admin.tree as unknown as { props: Parameters<typeof SearchProvider>[0] }).props.blankGroups).toBeUndefined();
  });

  it("leaves the notifications page out of a support visit", () => {
    const m = mountWithHooks(CustomerSearchProvider as (p: { apps: AppLink[]; notifications: boolean; children: ReactNode }) => ReactNode, { apps, notifications: false, children: null }, en);
    const tree = m.tree as unknown as { props: Parameters<typeof SearchProvider>[0] };
    expect(tree.props.items.map((i) => i.href)).not.toContain("/account/notifications");
  });

  it("names the list «Applications» in a support visit, and «Your applications» outside one", () => {
    type P = { apps: AppLink[]; visit?: boolean; children: ReactNode };
    const label = (visit?: boolean) => {
      const m = mountWithHooks(CustomerSearchProvider as (p: P) => ReactNode, { apps, visit, children: null }, en);
      return (m.tree as unknown as { props: Parameters<typeof SearchProvider>[0] }).props.items.find((i) => i.href === "/apps")!.label;
    };
    expect(label(true)).toBe(en.apps.nav);
    expect(label(false)).toBe(en.shell.yourSites);
    expect(label()).toBe(en.shell.yourSites);
  });
});

describe("the search's files", () => {
  const FILES = ["components/layout/search-index.ts", "components/layout/search.tsx", "components/layout/admin-search.tsx", "components/customer/customer-search.tsx", "components/layout/target-row.ts"];

  it.each(FILES)("%s names no off-scale size, no shadow, no outline-none and no dark: class", (file) => {
    // The one 16 px class is the field's, which is `text-base md:text-body` so a phone does not zoom into it (pinned above).
    const text = source(file).replace("text-base md:text-body", "");
    expect(text).not.toMatch(TEXT_SIZE);
    expect(text).not.toMatch(SHADOW);
    expect(text).not.toContain("outline-none");
    expect(text).not.toContain("dark:");
  });

  it.each(FILES)("%s reads nothing that writes: no CSRF header, no method but GET", (file) => {
    const text = source(file);
    expect(text).not.toMatch(/x-csrf-token/i);
    expect(text).not.toMatch(/method:\s*"(?:POST|PUT|PATCH|DELETE)"/);
  });

  it("the customer's search reads nothing: it has no fetch, and takes only the list its layout read", () => {
    const text = source("components/customer/customer-search.tsx");
    expect(text).not.toContain("fetch(");
    expect(text).not.toMatch(/loadRecords/);
    expect(text).not.toMatch(/server-api|upstream/);
  });

  it("the index is plain code: no client marker, no React, and the DTOs come in as types", () => {
    const text = source("components/layout/search-index.ts");
    expect(text).not.toContain('"use client"');
    expect(text).not.toMatch(/from "react"/);
    expect(text).not.toMatch(/server-api/);
    for (const line of text.split("\n").filter((l) => l.includes("@hosting-panel/contracts"))) expect(line).toMatch(/^import type /);
  });

  it("the index takes the administrator's addresses from the navigation, never the two that the customer files may not name", () => {
    for (const file of ["components/layout/search-index.ts", "components/layout/search.tsx", "components/layout/admin-search.tsx"]) {
      expect(source(file), file).not.toMatch(/\/admin\/firewall|\/admin\/updates/);
    }
  });

  it("the provider's listener sits in the bubble phase and in no capture", () => {
    const text = source("components/layout/search.tsx");
    expect(text).toMatch(/window\.addEventListener\("keydown", [^,)]+\)/);
    expect(text).not.toMatch(/addEventListener\("keydown",[^)]*,\s*(?:true|\{)/);
  });
});

describe("the words", () => {
  it("are the same keys in both languages, with the groups named", () => {
    for (const m of [en, itMsgs]) {
      expect(Object.keys(m.shell.search).sort()).toEqual(["capNote", "empty", "groups", "label", "loading", "placeholder", "recordsError", "shortcut"]);
      expect(Object.keys(m.shell.search.groups)).toEqual(["pages", "applications", "customers", "users"]);
    }
    expect(en.shell.search).toMatchObject({ label: "Search", placeholder: "Search...", shortcut: "Ctrl K", empty: "Nothing found", loading: "Loading..." });
    expect(itMsgs.shell.search).toMatchObject({ label: "Cerca", placeholder: "Cerca...", shortcut: "Ctrl K", empty: "Nessun risultato", loading: "Caricamento..." });
    // The count is the limit, written by the panel: both languages leave its place in the sentence.
    for (const m of [en, itMsgs]) expect(m.shell.search.capNote).toContain("{count}");
  });
});
