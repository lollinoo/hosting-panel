// The shared frame (DESIGN.md, "The shell"): the sidebar, the top bar with the breadcrumb, one main with a skip link, the
// administrator's switcher with the address the browser used, and the layouts that mount them.
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FOCUS_RING } from "@/components/ui/focus";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { BrandingProvider } from "@/branding/provider";

const session = vi.hoisted(() => ({ current: null as unknown }));
const fetchUpstream = vi.hoisted(() => vi.fn());
const request = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
const nav = vi.hoisted(() => ({ pathname: "/admin/health" }));

vi.mock("@/lib/server-session", () => ({
  getServerSession: async () => session.current,
  getSessionFromRequest: async () => session.current,
}));
vi.mock("@/lib/upstream", async () => ({
  ...(await vi.importActual<object>("@/lib/upstream")),
  fetchUpstream: (...a: unknown[]) => fetchUpstream(...a),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "203.0.113.10:3000", ...request.headers }) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => nav.pathname,
}));
// The menu's items render only when it is open: render them inline, so the footer's menu is in the markup.
vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement: h, Fragment } = await import("react");
  const part = () => ({ children }: { children?: ReactNode }) => h(Fragment, null, children);
  return {
    DropdownMenu: part(),
    DropdownMenuTrigger: part(),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h("div", { "data-menu": "" }, children),
    DropdownMenuItem: part(),
    DropdownMenuLabel: part(),
    DropdownMenuSeparator: () => null,
    DropdownMenuRadioGroup: part(),
    DropdownMenuRadioItem: part(),
  };
});

import AdminLayout from "@/app/admin/layout";
import AccountPage from "@/app/(customer)/account/page";
import CustomerGroupLayout from "@/app/(customer)/layout";
import { AdminBreadcrumb, AdminSwitcher, adminCrumbs } from "@/components/layout/admin-shell";
import { AppShell, Sidebar, isOverflowing, watchOverflow } from "@/components/layout/app-shell";
import { Breadcrumb, type Crumb } from "@/components/layout/breadcrumb";
import { adminNavGroups, pathOfNavRow } from "@/components/layout/sidebar-nav";
import { getServerAddress, serverAddress } from "@/lib/server-address";
import { els, mountWithHooks } from "./hook-runtime";

const SRC = path.resolve(__dirname, "../src");
const source = (file: string) => fs.readFileSync(path.join(SRC, file), "utf-8");

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
// A text size that is not on the type scale: the scale is `text-title` ... `text-label`.
const TEXT_SIZE = /(?<![\w-])text-(?:xs|sm|base|lg|[2-9]?xl|\[\d[^\]]*\])(?![\w-])/;

const unescape = (value: string) => value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const html = (m: Messages, node: ReactNode) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));
const p = (text: string) => createElement("p", null, text);

/** The opening tag of the first element in the markup that carries the attribute. */
const tagWith = (markup: string, attribute: string): string => {
  const found = new RegExp(`<[a-z]+\\s[^>]*${attribute}[^>]*>`).exec(markup);
  expect(found, attribute).not.toBeNull();
  return found![0];
};

/** The opening tag that starts at `from`. */
const tagAt = (markup: string, from: number) => markup.slice(from, markup.indexOf(">", from) + 1);
/** The classes of the first element whose opening tag begins with `start`. */
const classesOf = (markup: string, start: string): string[] => {
  const at = markup.indexOf(start);
  expect(at, start).toBeGreaterThan(-1);
  const found = /class="([^"]*)"/.exec(tagAt(markup, at));
  expect(found, start).not.toBeNull();
  return found![1]!.split(/\s+/);
};
/** The classes of the link to `href` (Next's `Link` writes `class` before `href`, so the tag is found by the attribute). */
const linkClasses = (markup: string, href: string): string[] => {
  const found = new RegExp(`<a [^>]*href="${href}"[^>]*>`).exec(markup);
  expect(found, href).not.toBeNull();
  return /class="([^"]*)"/.exec(found![0])![1]!.split(/\s+/);
};
const inOrder = (markup: string, parts: string[]) => {
  const at = parts.map((part) => markup.indexOf(part));
  for (const [i, index] of at.entries()) expect(index, parts[i]).toBeGreaterThan(-1);
  for (let i = 1; i < at.length; i++) expect(at[i]!, `${parts[i - 1]} before ${parts[i]}`).toBeGreaterThan(at[i - 1]!);
};
const range = (markup: string, open: string, close: string): [number, number] => [markup.indexOf(open), markup.indexOf(close)];
const within = (markup: string, part: string, [from, to]: [number, number]) => {
  const at = markup.indexOf(part);
  return at > from && at < to;
};

beforeEach(() => {
  vi.clearAllMocks();
  request.headers = {};
  nav.pathname = "/admin/health";
  session.current = null;
});

describe("the frame's order and its one main", () => {
  const shell = (extra: Record<string, ReactNode> = { search: p("FIND") }) =>
    html(en, createElement(AppShell, { sidebar: p("SIDE"), breadcrumb: p("CRUMBS"), notice: p("NOTE"), children: p("PAGE"), ...extra }));

  it("opens with the skip link, which names the main and is hidden until focused", () => {
    const h = shell();
    expect(h.startsWith('<a href="#main"')).toBe(true);
    const tag = tagAt(h, 0);
    const classes = classesOf(h, "<a ");
    for (const c of ["sr-only", "focus:not-sr-only", ...FOCUS_RING.split(/\s+/)]) expect(classes, tag).toContain(c);
    // `not-sr-only` sets the padding to 0, so the link asks for its own again when it is shown.
    for (const c of ["focus:px-3", "focus:py-2", "focus:fixed", "focus:z-50", "bg-surface"]) expect(classes, tag).toContain(c);
    expect(classes, tag).not.toContain("px-3");
    expect(classes, tag).not.toContain("py-2");
    expect(h.slice(tag.length, h.indexOf("</a>"))).toBe(en.shell.skipToContent);
    expect(html(itMsgs, createElement(AppShell, { sidebar: null, breadcrumb: null, children: null }))).toContain(`>${itMsgs.shell.skipToContent}</a>`);
  });

  it("is skip link, aside, header (crumbs, actions, search), notice, then the main with the page", () => {
    inOrder(shell(), ['<a href="#main"', "<aside", "SIDE", "<header", "CRUMBS", 'data-slot="top-bar-actions"', "FIND", "NOTE", '<main id="main" tabindex="-1"', "PAGE"]);
  });

  it("has exactly one main, and the notice, the crumbs and the search are outside it", () => {
    const h = shell();
    expect(h.match(/<main/g)).toHaveLength(1);
    const main = range(h, "<main", "</main>");
    for (const part of ["NOTE", "CRUMBS", "FIND", "SIDE"]) expect(within(h, part, main), part).toBe(false);
    expect(within(h, "PAGE", main)).toBe(true);
  });

  it("holds no search when none is given, and keeps the actions region", () => {
    const h = shell({});
    const header = range(h, "<header", "</header>");
    expect(h).not.toContain("FIND");
    expect(within(h, 'data-slot="top-bar-actions"', header)).toBe(true);
    expect(within(h, "CRUMBS", header)).toBe(true);
  });

  it("renders without a notice", () => {
    const h = html(en, createElement(AppShell, { sidebar: p("SIDE"), breadcrumb: p("CRUMBS"), children: p("PAGE") }));
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).not.toContain("NOTE");
  });
});

describe("the frame's measures", () => {
  const h = html(en, createElement(AppShell, { sidebar: p("SIDE"), breadcrumb: p("CRUMBS"), search: p("FIND"), children: p("PAGE") }));

  it("the aside is 240 px, sticky and as tall as the window, on the chrome ground, with an edge", () => {
    const classes = classesOf(h, "<aside");
    for (const c of ["w-60", "shrink-0", "border-r", "bg-chrome", "sticky", "top-0", "h-dvh"]) expect(classes).toContain(c);
  });

  it("the top bar is 56 px, full width, on the chrome ground, with an edge, and the actions region is empty and before the search", () => {
    const classes = classesOf(h, "<header");
    for (const c of ["h-14", "border-b", "bg-chrome", "shrink-0"]) expect(classes).toContain(c);
    // The padding is in the row inside, which has the page's box: the bar itself has none, so its ground and edge reach both sides.
    for (const c of ["px-4", "lg:px-8", "sm:px-8", "max-w-360", "mx-auto"]) expect(classes).not.toContain(c);
    // The region comes first in the cluster at the right and the search last, so the search keeps its place at the edge of the bar
    // when a page fills the region after it has mounted.
    expect(h).toMatch(/<div data-slot="top-bar-actions"[^>]*><\/div><p>FIND<\/p><\/div><\/div><\/header>/);
  });

  it("the top bar stays in reach: sticky at the top of the column, over the page and under the overlays", () => {
    const classes = classesOf(h, "<header");
    for (const c of ["sticky", "top-0", "z-30", "bg-chrome"]) expect(classes).toContain(c);
    // The bar is opaque, so the page does not show through it; an overlay (dialog, menu, drawer) is z-50.
    expect(classes.some((c) => /^bg-chrome\//.test(c))).toBe(false);
    expect(classes).not.toContain("z-50");
    expect(classesOf(h, "<aside")).not.toContain("z-30");
  });

  it("the top bar's row is in the box of the page, so the crumb starts where the title does and the search ends where the content does", () => {
    const row = classesOf(h, '<div class="mx-auto flex h-full');
    for (const c of ["mx-auto", "flex", "h-full", "w-full", "max-w-360", "items-center", "gap-3", "px-4", "sm:px-8"]) expect(row).toContain(c);
    expect(row).not.toContain("lg:px-8");
    const main = classesOf(h, "<main");
    for (const c of ["mx-auto", "w-full", "max-w-360", "px-4", "sm:px-8"]) expect(main).toContain(c);
    // The menu button, the crumbs, the actions and the search are all inside that row, in that order.
    const header = range(h, "<header", "</header>");
    const rowAt = h.indexOf('<div class="mx-auto flex h-full');
    expect(rowAt).toBeGreaterThan(header[0]);
    for (const part of [`aria-label="${en.shell.openMenu}"`, "CRUMBS", 'data-slot="top-bar-actions"', "FIND"]) expect(h.indexOf(part), part).toBeGreaterThan(rowAt);
  });

  it("the actions region takes no room while it is empty", () => {
    const classes = classesOf(h, '<div data-slot="top-bar-actions"');
    expect(classes).toContain("empty:hidden");
  });

  it("a link to a place on the page lands below the bar: the page keeps the bar's 56 px as its scroll padding", () => {
    const css = fs.readFileSync(path.join(SRC, "app/globals.css"), "utf-8");
    const rule = /(?:^|\s)html\s*\{([^}]*)\}/m.exec(css);
    expect(rule, "an html rule in globals.css").not.toBeNull();
    expect(rule![1]).toMatch(/scroll-padding-top:\s*3\.5rem\s*;/);
  });

  it("the main is at most 1440 px, padded 28 px at the top, and has no outline of its own", () => {
    const classes = classesOf(h, "<main");
    for (const c of ["max-w-360", "pt-7", "sm:px-8", "outline-hidden", "mx-auto", "w-full", "flex-1"]) expect(classes).toContain(c);
  });

  it("the window scrolls: the column is not a scroller", () => {
    expect(classesOf(h, '<div class="flex min-w-0 flex-1 flex-col"')).not.toContain("overflow-y-auto");
    expect(classesOf(h, "<main")).not.toContain("overflow-y-auto");
  });
});

describe("Sidebar", () => {
  const side = (extra: Record<string, ReactNode> = { search: p("FIND") }) =>
    html(en, createElement(Sidebar, { switcher: p("SWITCH"), footer: p("FOOT"), children: p("NAV"), ...extra }));

  it("is the switcher, the search, the navigation and the footer, in that order", () => {
    inOrder(side(), ["SWITCH", "FIND", "NAV", "FOOT"]);
  });

  it("scrolls only the navigation, and the footer holds the place of an edge above it", () => {
    const h = side();
    const box = (text: string) => {
      const found = new RegExp(`<div class="([^"]*)">(?:<div>)?<p>${text}</p>`).exec(h);
      expect(found, text).not.toBeNull();
      return found![1]!.split(/\s+/);
    };
    for (const c of ["min-h-0", "flex-1", "overflow-y-auto"]) expect(box("NAV")).toContain(c);
    // The edge is there but not painted until the navigation overflows, so it never moves the footer.
    for (const c of ["border-t", "border-transparent"]) expect(box("FOOT")).toContain(c);
    for (const c of ["flex", "h-full", "min-h-0", "flex-col"]) expect(classesOf(h, "<div")).toContain(c);
  });

  it("renders no empty search box without a search", () => {
    const withSearch = side().match(/<div/g)!.length;
    const without = side({});
    expect(without.match(/<div/g)!.length).toBe(withSearch - 1);
    expect(without).not.toContain("pb-2");
    expect(without).not.toContain("FIND");
    inOrder(without, ["SWITCH", "NAV", "FOOT"]);
  });
});

describe("The sidebar's overflow cue", () => {
  type Box = { scrollHeight: number; clientHeight: number; children: unknown[] };
  const aBox = (scrollHeight: number, clientHeight: number): Box => ({ scrollHeight, clientHeight, children: [{ name: "content" }] });
  const asElement = (box: Box) => box as unknown as HTMLElement;

  class FakeObserver {
    static made: FakeObserver[] = [];
    observed: unknown[] = [];
    stopped = false;
    constructor(readonly onResize: () => void) {
      FakeObserver.made.push(this);
    }
    observe(el: unknown) {
      this.observed.push(el);
    }
    disconnect() {
      this.stopped = true;
    }
  }
  beforeEach(() => {
    FakeObserver.made = [];
  });

  it("a box overflows only when its content is taller than it", () => {
    expect(isOverflowing(aBox(500, 400))).toBe(true);
    expect(isOverflowing(aBox(400, 400))).toBe(false);
    expect(isOverflowing(aBox(300, 400))).toBe(false);
  });

  it("is told now, and at each change of size of the box or of what it holds, and stops when told to", () => {
    const box = aBox(300, 400);
    const told: boolean[] = [];
    const stop = watchOverflow(asElement(box), (overflowing) => told.push(overflowing), FakeObserver);
    expect(told).toEqual([false]);
    const [observer] = FakeObserver.made;
    expect(observer!.observed).toEqual([box, ...box.children]);
    box.scrollHeight = 500;
    observer!.onResize();
    box.clientHeight = 600;
    observer!.onResize();
    expect(told).toEqual([false, true, false]);
    stop();
    expect(observer!.stopped).toBe(true);
  });

  it("paints the edge above the footer only while the navigation overflows, and none when it fits", () => {
    vi.stubGlobal("ResizeObserver", FakeObserver);
    try {
      const mounted = mountWithHooks(Sidebar, { switcher: p("SWITCH"), footer: p("FOOT"), children: p("NAV") }, en);
      const footer = () => {
        const found = /<div class="([^"]*)"><p>FOOT<\/p>/.exec(renderToStaticMarkup(mounted.tree));
        expect(found).not.toBeNull();
        return found![1]!.split(/\s+/);
      };
      // Before anything is measured, and while the navigation fits: no edge.
      expect(footer()).toContain("border-transparent");
      const box = aBox(300, 400);
      const navBox = els(mounted.tree).find((e) => String(e.props.className).includes("overflow-y-auto"));
      expect(navBox).toBeDefined();
      (navBox!.props.ref as (el: unknown) => void)(box);
      mounted.render();
      expect(footer()).toContain("border-transparent");
      expect(FakeObserver.made).toHaveLength(1);
      // The navigation grows past the box (a longer list, a shorter window): the edge shows.
      box.scrollHeight = 500;
      FakeObserver.made[0]!.onResize();
      mounted.render();
      expect(footer()).toContain("border-t");
      expect(footer()).not.toContain("border-transparent");
      // It fits again: the edge is gone.
      box.scrollHeight = 380;
      FakeObserver.made[0]!.onResize();
      mounted.render();
      expect(footer()).toContain("border-transparent");
      mounted.unmount();
      expect(FakeObserver.made[0]!.stopped).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Breadcrumb", () => {
  const two: Crumb[] = [
    { label: "Administration", href: "/admin/hosts" },
    { label: "Health", href: null },
  ];
  const crumbs = (items: Crumb[]) => html(en, createElement(Breadcrumb, { items }));

  it("is a navigation named Breadcrumb that holds an ordered list", () => {
    const h = crumbs(two);
    expect(h.startsWith('<nav aria-label="Breadcrumb"')).toBe(true);
    expect(en.shell.breadcrumb).toBe("Breadcrumb");
    expect(h).toMatch(/<nav[^>]*><ol /);
    expect(classesOf(h, "<ol")).toEqual(expect.arrayContaining(["flex", "min-w-0", "items-center", "gap-1.5", "text-body"]));
    expect(crumbs(two).replace(/<[^>]*>/g, "")).toBe("Administration/Health");
    expect(html(itMsgs, createElement(Breadcrumb, { items: two }))).toContain(`aria-label="${itMsgs.shell.breadcrumb}"`);
  });

  it("links the first item, muted, and hides it on a phone", () => {
    const h = crumbs(two);
    const link = linkClasses(h, "/admin/hosts");
    for (const c of ["text-muted-2", "hover:text-foreground", "truncate", ...FOCUS_RING.split(/\s+/)]) expect(link).toContain(c);
    expect(link).not.toContain("font-medium");
    const first = classesOf(h, "<li");
    for (const c of ["hidden", "sm:flex", "min-w-0"]) expect(first).toContain(c);
  });

  it("gives every crumb its full text as a title, a link and the page alike, so a cut one can be read", () => {
    const h = crumbs([
      { label: "Administration & more", href: "/admin/hosts" },
      { label: "Health", href: null },
    ]);
    expect(tagWith(h, 'href="/admin/hosts"')).toContain('title="Administration & more"');
    expect(tagWith(h, 'aria-current="page"')).toContain('title="Health"');
  });

  it("has one separator, hidden from assistive technology, that goes with the item before it", () => {
    const h = crumbs(two);
    expect(h.match(/aria-hidden="true"/g)).toHaveLength(1);
    expect(h).toMatch(/<span aria-hidden="true" class="[^"]*\btext-faint\b[^"]*">\/<\/span>/);
    // on a phone the first item is hidden, and its separator must go with it
    expect(h.indexOf('aria-hidden="true"')).toBeLessThan(h.indexOf("</li>"));
  });

  it("marks the last item as the current page, strongest of all, and shown on a phone", () => {
    const h = crumbs(two);
    const last = h.indexOf('<span aria-current="page"');
    expect(last).toBeGreaterThan(h.indexOf('href="/admin/hosts"'));
    const classes = classesOf(h, '<span aria-current="page"');
    for (const c of ["text-foreground", "font-medium", "truncate"]) expect(classes).toContain(c);
    const items = h.match(/<li[^>]*>/g)!;
    const lastLi = /class="([^"]*)"/.exec(items.at(-1)!)![1]!.split(/\s+/);
    expect(lastLi).toEqual(expect.arrayContaining(["min-w-0", "flex"]));
    expect(lastLi).not.toContain("hidden");
    expect(h.match(/aria-current/g)).toHaveLength(1);
  });

  it("gives a single item no separator", () => {
    const h = crumbs([{ label: "Administration", href: null }]);
    expect(h).not.toContain("aria-hidden");
    expect(h).toContain('<span aria-current="page"');
    expect(h.match(/<li/g)).toHaveLength(1);
  });

  it("links a last item that has an address, without marking it as the current page", () => {
    const h = crumbs([
      { label: "Administration", href: "/admin/hosts" },
      { label: "Applications", href: "/admin/sites" },
    ]);
    expect(h).not.toContain("aria-current");
    expect(h).toContain('href="/admin/sites"');
    expect(linkClasses(h, "/admin/sites")).toEqual(expect.arrayContaining(["truncate", ...FOCUS_RING.split(/\s+/)]));
    expect(h.match(/aria-hidden="true"/g)).toHaveLength(1);
  });

  it("cuts a long label inside a box that may shrink", () => {
    const h = crumbs([
      { label: "A".repeat(200), href: "/admin/hosts" },
      { label: "B".repeat(200), href: null },
    ]);
    for (const li of h.match(/<li[^>]*>/g)!) expect(li).toContain("min-w-0");
    expect(h.match(/truncate/g)!.length).toBe(2);
  });
});

describe("adminCrumbs", () => {
  const groups = adminNavGroups(true);
  const crumbs = (pathname: string, m: Messages = en) => adminCrumbs(m, pathname, groups);
  const root = { label: "Administration", href: "/admin/hosts" };

  it.each([
    ["/admin/health", [root, { label: "Health", href: null }]],
    ["/admin/hosts", [root, { label: "Server", href: null }]],
    ["/admin/sites", [root, { label: "Applications", href: null }]],
    ["/admin/sites/s1/domains", [root, { label: "Applications", href: "/admin/sites" }]],
    ["/admin/apps/st1", [root, { label: "Applications", href: "/admin/sites" }]],
    ["/admin/templates/apps/new", [root, { label: "Templates", href: "/admin/templates" }]],
    ["/account", [root, { label: "Account", href: null }]],
    ["/admin/unknown", [{ label: "Administration", href: null }]],
    ["/admin/sitesx", [{ label: "Administration", href: null }]],
  ] as const)("%s", (pathname, expected) => {
    expect(crumbs(pathname)).toEqual(expected);
  });

  it("names the crumbs in the language in force", () => {
    expect(crumbs("/admin/health", itMsgs)).toEqual([
      { label: itMsgs.admin.nav.label, href: "/admin/hosts" },
      { label: itMsgs.admin.nav.health, href: null },
    ]);
    expect(crumbs("/account", itMsgs).at(-1)).toEqual({ label: itMsgs.shell.account, href: null });
  });

  it("names the registry logins page whether or not its entry is in the sidebar", () => {
    const expected = [root, { label: en.admin.nav.registryLogins, href: null }];
    expect(adminCrumbs(en, "/admin/registry-logins", adminNavGroups(true))).toEqual(expected);
    expect(adminCrumbs(en, "/admin/registry-logins", adminNavGroups(false))).toEqual(expected);
  });

  it("reads the application pages as the sidebar does: one mapping, shared", () => {
    expect(pathOfNavRow("/admin/apps/st1")).toBe("/admin/sites");
    expect(pathOfNavRow("/admin/apps")).toBe("/admin/apps");
    expect(pathOfNavRow("/admin/health")).toBe("/admin/health");
    const frame = source("components/layout/admin-shell.tsx");
    expect(frame).toMatch(/\bpathOfNavRow\b/);
    expect(frame).not.toContain("/admin/apps");
  });
});

describe("AdminBreadcrumb", () => {
  it("names the page the path is on", () => {
    nav.pathname = "/admin/certificates";
    const h = html(en, createElement(AdminBreadcrumb, { applicationTemplatesAvailable: false }));
    expect(h).toContain('<nav aria-label="Breadcrumb"');
    expect(h.replace(/<[^>]*>/g, "")).toBe("Administration/Certificates");
    expect(linkClasses(h, "/admin/hosts")).toContain("text-muted-2");
    expect(h).toContain('<span aria-current="page"');
  });

  it("names the registry logins page even where its sidebar entry is off, so its feature-off page still has a crumb", () => {
    nav.pathname = "/admin/registry-logins";
    for (const applicationTemplatesAvailable of [true, false]) {
      expect(html(en, createElement(AdminBreadcrumb, { applicationTemplatesAvailable })).replace(/<[^>]*>/g, "")).toBe("Administration/Registry logins");
    }
  });
});

describe("serverAddress", () => {
  it.each([
    [null, "panel.example.com:3000", "panel.example.com"],
    ["a.example.com, b.example.com", "x.example.com", "a.example.com"],
    ["  a.example.com  ", "x.example.com", "a.example.com"],
    [null, "203.0.113.10", "203.0.113.10"],
    [null, "203.0.113.10:8080", "203.0.113.10"],
    [null, "[2001:db8::1]:443", "[2001:db8::1]"],
    [null, "[2001:db8::1]", "[2001:db8::1]"],
    ["", "panel.example.com", "panel.example.com"],
    [" , b.example.com", "panel.example.com", "panel.example.com"],
    [null, "Panel-1.Example.com", "Panel-1.Example.com"],
  ] as const)("%j and %j give %j", (forwarded, host, expected) => {
    expect(serverAddress(forwarded, host)).toBe(expected);
  });

  it.each([
    [null, "<img src=x>"],
    [null, null],
    ["", ""],
    ["<img src=x>", "panel.example.com"],
    [null, "panel.example.com/path"],
    [null, "user@panel.example.com"],
    [null, "panel.example.com:abc"],
    [null, "a..example.com"],
    [null, "panel.example.com."],
    [null, "[2001:db8::1]x"],
    [null, "[<img>]"],
    [null, "2001:db8::1"],
    [null, "a_b.example.com"],
    [null, `${"a".repeat(64)}.example.com`],
  ] as const)("%j and %j give nothing", (forwarded, host) => {
    expect(serverAddress(forwarded, host)).toBeNull();
  });

  it("accepts a name of 253 characters and refuses one of 254", () => {
    const name = (last: number) => [63, 63, 63, last].map((n) => "a".repeat(n)).join(".");
    expect(name(61)).toHaveLength(253);
    expect(name(62)).toHaveLength(254);
    expect(serverAddress(null, name(61))).toBe(name(61));
    expect(serverAddress(null, name(62))).toBeNull();
    expect(serverAddress(null, `${name(62)}:443`)).toBeNull();
  });

  it("getServerAddress reads the two headers of the request", async () => {
    expect(await getServerAddress()).toBe("203.0.113.10");
    request.headers = { "x-forwarded-host": "panel.example.com" };
    expect(await getServerAddress()).toBe("panel.example.com");
    request.headers = { "x-forwarded-host": "<img src=x>" };
    expect(await getServerAddress()).toBeNull();
  });
});

describe("AdminSwitcher", () => {
  const switcher = (address: string | null) => html(en, createElement(AdminSwitcher, { serverAddress: address }));
  /** The classes of the paragraph whose text begins with `text`. */
  const paragraphBefore = (markup: string, text: string): string[] => {
    const found = new RegExp(`<p class="([^"]*)"[^>]*>${text}`).exec(markup);
    expect(found, text).not.toBeNull();
    return found![1]!.split(/\s+/);
  };

  it("is the mark, the name and the server's address, in that order, and does nothing when pressed", () => {
    const h = switcher("203.0.113.10");
    inOrder(h, ['aria-hidden="true"', ">HP<", ">Administration<", `${en.shell.switcher.server} `, '<span class="font-mono">203.0.113.10</span>']);
    expect(h).not.toContain("<button");
    expect(h).not.toContain("<a ");
    expect(en.shell.switcher.server).toBe("Server");
    expect(itMsgs.shell.switcher.server).toBe("Server");
  });

  it("draws the mark, the name and the address in their recipes", () => {
    const h = switcher("203.0.113.10");
    const mark = classesOf(h, '<span aria-hidden="true"');
    for (const c of ["size-8", "rounded-md", "bg-accent", "text-on-accent", "text-label", "font-semibold"]) expect(mark).toContain(c);
    expect(paragraphBefore(h, "Administration")).toEqual(expect.arrayContaining(["truncate", "text-body", "font-semibold"]));
    expect(paragraphBefore(h, en.shell.switcher.server)).toEqual(expect.arrayContaining(["truncate", "text-caption", "text-muted-2"]));
  });

  it("names itself in the language in force", () => {
    expect(html(itMsgs, createElement(AdminSwitcher, { serverAddress: null }))).toContain(`>${itMsgs.admin.nav.label}<`);
  });

  describe("the mark follows the panel's name", () => {
    const named = (name: string) =>
      html(en, createElement(BrandingProvider, { branding: { name, accent: "teal" }, children: createElement(AdminSwitcher, { serverAddress: null }) }));

    it("is the two first letters of the stored name, and the whole name is there for a screen reader", () => {
      const h = named("Studio Rossi Web");
      expect(h).toMatch(/<span aria-hidden="true"[^>]*>SR<\/span>/);
      expect(h).not.toContain(">HP<");
      expect(h).toMatch(/<span class="sr-only">Studio Rossi Web<\/span>/);
    });

    it("is one letter for a one-word name", () => {
      expect(named("Rossi")).toMatch(/<span aria-hidden="true"[^>]*>R<\/span>/);
    });

    it("is HP, with Hosting Panel read out, until a name is stored", () => {
      const h = switcher(null);
      expect(h).toMatch(/<span aria-hidden="true"[^>]*>HP<\/span>/);
      expect(h).toMatch(/<span class="sr-only">Hosting Panel<\/span>/);
    });

    it("escapes the name", () => {
      // `html` above unescapes its result, so this one reads the raw markup.
      const h = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: "en",
          messages: en,
          children: createElement(BrandingProvider, { branding: { name: "<i>Bad</i>", accent: "teal" }, children: createElement(AdminSwitcher, { serverAddress: null }) }),
        }),
      );
      expect(h).not.toContain("<i>");
      expect(h).toContain("&lt;i&gt;Bad&lt;/i&gt;");
    });

    it("keeps the line that says Administration", () => {
      expect(named("Studio Rossi")).toContain(`>${en.admin.nav.label}<`);
    });
  });

  it("is as high as the customer's switcher (p-1.5 around its lines), and not a control, so it has no hover", () => {
    const h = switcher("203.0.113.10");
    const box = classesOf(h, "<div");
    for (const c of ["flex", "min-w-0", "items-center", "gap-2.5", "p-1.5"]) expect(box).toContain(c);
    for (const c of ["px-1.5", "py-1"]) expect(box).not.toContain(c);
    expect(box.filter((c) => c.startsWith("hover:") || c.startsWith("group-hover:"))).toEqual([]);
  });

  it("shows no address line when there is none to show", () => {
    const h = switcher(null);
    expect(h).not.toContain("font-mono");
    expect(h).not.toContain(en.shell.switcher.server);
    expect(h).toContain(">Administration<");
  });

  it("cuts a long address inside a box that may shrink, and keeps it whole in its title", () => {
    const long = `${"a".repeat(60)}.example.com`;
    const h = switcher(long);
    expect(h).toContain(`title="${en.shell.switcher.server} ${long}"`);
    expect(paragraphBefore(h, en.shell.switcher.server)).toContain("truncate");
    expect(h).toMatch(/<div class="[^"]*\bmin-w-0\b[^"]*"><p/);
  });
});

describe("the admin layout", () => {
  const sessionOf = (over: { isServerAdmin?: boolean; mustChangePassword?: boolean } = {}) => ({
    accessToken: "tok",
    csrfToken: "csrf",
    activeConsole: "admin",
    user: { id: "u1", name: "Maria Rossi", email: "maria@example.com", mustChangePassword: over.mustChangePassword ?? false, isServerAdmin: over.isServerAdmin ?? true },
  });
  const ok = (data: unknown) => ({ ok: true, status: 200, data: { data } });
  const me = (over: Record<string, unknown> = {}) => ({
    user: { id: "u1", email: "maria@example.com", name: "Maria Rossi", locale: "en", totpEnabled: false, mustChangePassword: false, isServerAdmin: true },
    globalRoles: [],
    hostingAdminOrgIds: [],
    memberships: [],
    platformCapabilities: {},
    ...over,
  });
  const upstream = (over: Record<string, unknown> = {}) => fetchUpstream.mockImplementation(async (path: string) => (path === "v1/me" ? ok(me(over)) : { ok: false, status: 404, error: {} }));
  const paths = () => fetchUpstream.mock.calls.map(([x]) => String(x));

  beforeEach(() => {
    session.current = sessionOf();
    upstream();
  });

  it("is the frame: the switcher with the address, the navigation, the crumbs, the footer and one main", async () => {
    const h = html(en, await AdminLayout({ children: createElement("p", { id: "page" }, "PAGE") }));
    expect(h).toContain("203.0.113.10");
    expect(h).toContain('<nav aria-label="Administration"');
    expect(h).toContain('<nav aria-label="Breadcrumb"');
    expect(h).toContain("Maria Rossi");
    expect(h).toContain(en.shell.roleAdmin);
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h.match(/<aside/g)).toHaveLength(1);
    expect(h.match(/<header/g)).toHaveLength(1);
    expect(h).toContain('<a href="#main"');
    inOrder(h, ["<aside", '<nav aria-label="Administration"', "<header", '<nav aria-label="Breadcrumb"', "<main", "PAGE"]);
    expect(h.indexOf('<nav aria-label="Administration"')).toBeLessThan(h.indexOf(en.shell.roleAdmin));
    expect(paths()).toEqual(["v1/me", "v1/admin/change-requests/count"]);
  });

  it("adds the pending customer request count only to the Users link", async () => {
    fetchUpstream.mockImplementation(async (path: string) => ok(path === "v1/me" ? me() : { count: 3 }));
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    expect(h).toContain("Users (3)");
    expect(h.split("(3)")).toHaveLength(2);
  });

  it("puts the alert line and then the page inside the one main", async () => {
    const h = html(en, await AdminLayout({ children: createElement("p", { id: "page" }, "PAGE") }));
    const main = range(h, "<main", "</main>");
    expect(within(h, 'role="status"', main)).toBe(true);
    expect(within(h, "PAGE", main)).toBe(true);
    expect(h.indexOf('role="status"')).toBeLessThan(h.indexOf("PAGE"));
  });

  it("the sidebar is the one aside: the navigation sits in it and the aside is not nested", async () => {
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    const aside = range(h, "<aside", "</aside>");
    expect(within(h, '<nav aria-label="Administration"', aside)).toBe(true);
    expect(within(h, "203.0.113.10", aside)).toBe(true);
    expect(within(h, "PAGE", aside)).toBe(false);
  });

  it("puts the search field in the sidebar under the switcher and above the navigation", async () => {
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    const aside = range(h, "<aside", "</aside>");
    const at = h.indexOf("aria-keyshortcuts=");
    expect(at).toBeGreaterThan(aside[0]);
    expect(at).toBeLessThan(aside[1]);
    expect(at).toBeGreaterThan(h.indexOf("203.0.113.10"));
    expect(at).toBeLessThan(h.indexOf('<nav aria-label="Administration"'));
    // The field is the full-width one, and it is on the page from lg up, where the sidebar is.
    const field = /<button [^>]*aria-keyshortcuts=[^>]*>/.exec(h)![0];
    expect(field).toContain("w-full");
    expect(field).not.toContain("lg:hidden");
  });

  it("also puts the compact trigger in the top bar, after the crumbs and the actions, and hides it from lg", async () => {
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    expect(h.match(/aria-keyshortcuts=/g)).toHaveLength(2);
    const header = range(h, "<header", "</header>");
    const triggers = [...h.matchAll(/<button [^>]*aria-keyshortcuts=[^>]*>/g)];
    const bar = triggers.find((t) => t.index > header[0] && t.index < header[1]);
    expect(bar, "a trigger inside the top bar").toBeDefined();
    const classes = /class="([^"]*)"/.exec(bar![0])![1]!.split(/\s+/);
    for (const c of ["size-8.5", "sm:w-70", "lg:hidden"]) expect(classes).toContain(c);
    expect(classes).not.toContain("w-full");
    expect(bar!.index).toBeGreaterThan(h.indexOf('<nav aria-label="Breadcrumb"'));
    expect(bar!.index).toBeGreaterThan(h.indexOf('data-slot="top-bar-actions"'));
    expect(bar![0]).toContain(`aria-label="${en.shell.search.label}"`);
  });

  it("a header that is not a host name never reaches the markup", async () => {
    request.headers = { "x-forwarded-host": "<img src=x>" };
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    for (const part of ["<img", "img src", en.shell.switcher.server + " "]) expect(h).not.toContain(part);
    expect(h).not.toContain("203.0.113.10");
  });

  it("uses the forwarded host over the host header", async () => {
    request.headers = { "x-forwarded-host": "panel.example.com" };
    const h = html(en, await AdminLayout({ children: p("PAGE") }));
    expect(h).toContain("panel.example.com");
    expect(h).not.toContain("203.0.113.10");
  });

  it("keeps its guards before anything is read", async () => {
    session.current = null;
    await expect(AdminLayout({ children: p("PAGE") })).rejects.toThrow("REDIRECT /login");
    session.current = sessionOf({ isServerAdmin: false });
    await expect(AdminLayout({ children: p("PAGE") })).rejects.toThrow("REDIRECT /");
    session.current = sessionOf({ mustChangePassword: true });
    await expect(AdminLayout({ children: p("PAGE") })).rejects.toThrow("REDIRECT /account/change-password");
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it("lists the registry logins only where application templates are on", async () => {
    upstream({ platformCapabilities: { applicationTemplatesAvailable: true } });
    expect(html(en, await AdminLayout({ children: p("PAGE") }))).toContain('href="/admin/registry-logins"');
    upstream({ platformCapabilities: {} });
    expect(html(en, await AdminLayout({ children: p("PAGE") }))).not.toContain('href="/admin/registry-logins"');
  });
});

/** The account page as the router serves it: its content inside the shared layout of the customer's pages. */
const account = async () => CustomerGroupLayout({ children: await AccountPage() });

describe("an administrator who is also a member, on /account", () => {
  const admin = (over: Record<string, unknown> = {}) => ({
    accessToken: "tok",
    csrfToken: "csrf",
    activeConsole: "admin",
    user: { id: "u1", name: "Maria Rossi", email: "maria@example.com", mustChangePassword: false, isServerAdmin: true, ...over },
  });
  const me = {
    user: { id: "u1", email: "maria@example.com", name: "Maria Rossi", locale: "en", totpEnabled: true, mustChangePassword: false, isServerAdmin: true },
    globalRoles: [],
    hostingAdminOrgIds: [],
    memberships: [{ organizationId: "org_a1", organizationStatus: "active", organizationName: "Own Co", role: "owner" }],
    platformCapabilities: {},
  };
  const answer = (body: unknown) =>
    fetchUpstream.mockImplementation(async (path: string) => (path === "v1/me" ? { ok: true, status: 200, data: { data: body } } : { ok: false, status: 404, error: {} }));

  beforeEach(() => {
    session.current = admin();
    answer(me);
  });

  it("gets the administrator's frame, one main, and none of the customer's chrome", async () => {
    const h = html(en, await account());
    expect(h).toContain('<nav aria-label="Administration"');
    expect(h).toContain('<nav aria-label="Breadcrumb"');
    expect(h.split(en.account.title)).toHaveLength(2);
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(h).toContain(en.shell.roleAdmin);
    expect(h).not.toContain(en.shell.switchSite);
    expect(h).not.toContain("Own Co");
    // The page has no way back of its own: the breadcrumb and the sidebar carry it.
    expect(h).not.toContain('href="/"');
    expect(h).toContain(en.account.totpTitle);
  });

  it("is inside the main, and the crumbs say Account", async () => {
    nav.pathname = "/account";
    const h = html(en, await account());
    const main = range(h, "<main", "</main>");
    expect(within(h, en.account.title, main)).toBe(true);
    expect(within(h, 'href="/"', main)).toBe(false);
    const start = h.indexOf('<nav aria-label="Breadcrumb"');
    expect(h.slice(start, h.indexOf("</nav>", start)).replace(/<[^>]*>/g, "")).toBe("Administration/Account");
  });

  it("is the administrator's by the account alone: a stale admin cookie does not make a customer one", async () => {
    // The customer's frame answers a stale cookie as every other customer page does (the customer context sends it out of a
    // console it has no visit in): it never shows the administrator's frame to an account that is not one.
    session.current = { ...admin({ isServerAdmin: false }), activeConsole: "admin" };
    await expect(account()).rejects.toThrow("REDIRECT /admin/sites?support=ended");
  });

  it("keeps its guards: no session goes to login, a temporary password to the change page", async () => {
    session.current = null;
    await expect(account()).rejects.toThrow("REDIRECT /login");
    session.current = admin({ mustChangePassword: true });
    await expect(account()).rejects.toThrow("REDIRECT /account/change-password");
  });

  it("the shared layout alone keeps the same guards, whatever page it holds", async () => {
    session.current = null;
    await expect(CustomerGroupLayout({ children: p("PAGE") })).rejects.toThrow("REDIRECT /login");
    session.current = admin({ mustChangePassword: true });
    await expect(CustomerGroupLayout({ children: p("PAGE") })).rejects.toThrow("REDIRECT /account/change-password");
  });

  it("an administrator in a support visit gets the visited customer's frame with the banner, and still the administrator's footer", async () => {
    answer({ ...me, supportAccess: { organizationId: "org_v", organizationName: "Visited Co", expiresAt: "2026-12-07T10:00:00.000Z" } });
    nav.pathname = "/account";
    const h = html(en, await account());
    expect(h).toContain(`aria-label="${en.shell.switchSite}: Visited Co"`);
    expect(h).toContain("Support view: you are seeing the applications of Visited Co until");
    expect(h).not.toContain('<nav aria-label="Administration"');
    expect(h).toContain(en.shell.roleAdmin);
    expect(h).toContain(en.account.title);
    expect(h.match(/<main/g)).toHaveLength(1);
  });

  it("still shows the password form when the account could not be read", async () => {
    fetchUpstream.mockImplementation(async () => ({ ok: false, status: 500, error: {} }));
    const h = html(en, await account());
    expect(h).toContain(en.account.loadError);
    expect(h).toContain(en.account.title);
    expect(h.match(/<main/g)).toHaveLength(1);
  });
});

describe("the request reads the account once", () => {
  it("fetchServerMe is cached for the request", () => {
    expect(source("lib/server-api.ts")).toMatch(/export const fetchServerMe = cache\(/);
    expect(source("lib/server-api.ts")).toMatch(/import \{ cache \} from "react";/);
  });
});

describe("the old header is gone", () => {
  it("components/layout/header.tsx does not exist and nothing imports it", () => {
    expect(fs.existsSync(path.join(SRC, "components/layout/header.tsx"))).toBe(false);
    for (const file of ["app/admin/layout.tsx", "app/(customer)/layout.tsx", "app/(customer)/account/page.tsx"]) expect(source(file)).not.toMatch(/layout\/header/);
  });
});

describe("the frame files", () => {
  it.each(["app-shell.tsx", "breadcrumb.tsx", "admin-shell.tsx"])("%s names no off-scale size, no shadow, no outline-none and no dark: class", (file) => {
    const text = source(`components/layout/${file}`);
    expect(text).not.toMatch(TEXT_SIZE);
    expect(text).not.toMatch(SHADOW);
    expect(text).not.toContain("outline-none");
    expect(text).not.toContain("dark:");
  });

  // The drawer floats above the page, so its sheet is the one shell file that may carry a shadow; it keeps the other rules.
  it("sheet.tsx is the one shell file that carries a shadow, and names no off-scale size, no outline-none and no dark: class", () => {
    const text = source("components/ui/sheet.tsx");
    expect(text).toMatch(SHADOW);
    expect(text).not.toMatch(TEXT_SIZE);
    expect(text).not.toContain("outline-none");
    expect(text).not.toContain("dark:");
  });

  it("the layouts and the account page write no colour of their own", () => {
    for (const file of ["app/admin/layout.tsx", "app/(customer)/layout.tsx", "app/(customer)/account/page.tsx"]) {
      const text = source(file);
      expect(text, file).not.toMatch(SHADOW);
      expect(text, file).not.toContain("dark:");
    }
  });

  it("the account page writes no frame of its own, and the layout of the customer's pages calls the layouts as functions", () => {
    const page = source("app/(customer)/account/page.tsx");
    expect(page).not.toContain("<SidebarNav");
    expect(page).not.toMatch(/AdminLayout|CustomerLayout/);
    const layout = source("app/(customer)/layout.tsx");
    expect(layout).toMatch(/AdminLayout\(\{/);
    expect(layout).toMatch(/CustomerLayout\(\{/);
  });
});
