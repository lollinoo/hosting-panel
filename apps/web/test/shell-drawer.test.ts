// The navigation drawer (DESIGN.md, "The shell", "Drawer"): below `lg` the sidebar leaves the page and opens in a sheet from
// a button in the top bar. The sheet is a modal Radix dialog, so the focus trap, Escape and the return of focus are Radix's;
// what is pinned here is what the panel adds: the open state tied to the path, the classes, the words and the shadow rule.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog } from "@/components/ui/dialog";
import { FOCUS_RING } from "@/components/ui/focus";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { callHooks, els, mountWithHooks, textOf } from "./hook-runtime";

const nav = vi.hoisted(() => ({ pathname: "/admin/health", pushed: [] as string[] }));

// A push goes where the router would take the page: the path changes with it, and a hash alone changes nothing.
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => {
      nav.pushed.push(href);
      nav.pathname = href.split("#")[0]!;
    },
    refresh: vi.fn(),
  }),
  usePathname: () => nav.pathname,
}));
// The shell reaches the search through its context, and a component called with stand-in hooks gets the i18n value for every
// context. `search.value` is what a mounted provider gave, or nothing, which is a shell outside a provider.
const search = vi.hoisted(() => ({ value: null as { openSearch: () => void; watchPick: (listener: () => void) => () => void } | null }));
vi.mock("@/components/layout/search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/layout/search")>()),
  useSearch: () => search.value ?? { openSearch: () => {}, watchPick: () => () => {} },
}));
// The real sheet writes nothing while it is closed (Radix leaves a closed dialog's portal out), so its content could not be
// seen in static markup: these stand-ins keep the state and the content visible.
vi.mock("@/components/ui/sheet", async () => {
  const { createElement: h } = await import("react");
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => h("div", { "data-sheet": open ? "open" : "closed" }, children),
    SheetTrigger: ({ children }: { children?: ReactNode }) => children,
    SheetContent: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => h("div", { "data-sheet-content": "", onClick }, children),
    SheetTitle: ({ className, children }: { className?: string; children?: ReactNode }) => h("h2", { className }, children),
  };
});

import { AppShell, closeWhenWide, useRouteBoundOpen } from "@/components/layout/app-shell";
import { SearchPanel, SearchProvider } from "@/components/layout/search";
import type { SearchItem } from "@/components/layout/search-index";
import { Sheet, SheetContent } from "@/components/ui/sheet";

const SRC = path.resolve(__dirname, "../src");
const source = (file: string) => fs.readFileSync(path.join(SRC, file), "utf-8");

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;

const unescape = (value: string) => value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const html = (m: Messages, node: ReactNode) =>
  unescape(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: node })));
const p = (text: string) => createElement("p", null, text);

const shell = (m: Messages = en) =>
  html(m, createElement(AppShell, { sidebar: p("SIDE"), breadcrumb: p("CRUMBS"), search: p("FIND"), children: p("PAGE") }));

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
/** The markup between the first `open` and the first `close` after it. */
const between = (markup: string, open: string, close: string) => {
  const from = markup.indexOf(open);
  expect(from, open).toBeGreaterThan(-1);
  return markup.slice(from, markup.indexOf(close, from));
};

describe("the drawer's open state is tied to the path it was opened on", () => {
  const run = (pathname: string, slot0?: string | null) =>
    callHooks(((path: string) => useRouteBoundOpen(path) as unknown as ReactNode) as (path: string) => ReactNode, pathname, en, slot0 === undefined ? {} : { 0: slot0 });

  it("is closed to begin with", () => {
    expect(run("/admin/health").tree).toEqual([false, expect.any(Function)]);
  });

  it("is open on the path it was opened on", () => {
    expect((run("/admin/health", "/admin/health").tree as unknown as [boolean])[0]).toBe(true);
  });

  it("is closed once the path has changed, so a navigation closes the drawer", () => {
    expect((run("/admin/hosts", "/admin/health").tree as unknown as [boolean])[0]).toBe(false);
  });

  it("opening remembers the current path and closing forgets it", () => {
    const { tree, sets } = run("/admin/hosts");
    const setOpen = (tree as unknown as [boolean, (open: boolean) => void])[1];
    setOpen(true);
    setOpen(false);
    expect(sets).toEqual(["/admin/hosts", null]);
  });

  it("forgets the path on the first render at another one, and writes nothing otherwise", () => {
    expect(run("/admin/hosts", "/admin/health").sets).toEqual([null]);
    expect(run("/admin/health", "/admin/health").sets).toEqual([]);
    expect(run("/admin/hosts").sets).toEqual([]);
    expect(run("/admin/hosts", null).sets).toEqual([]);
  });

  describe("going back to the page it was opened on", () => {
    // The hook keeps its state between renders, as the shell does in a layout that stays mounted while the page changes.
    const view = (first: string) => {
      const mounted = mountWithHooks(((props: { path: string }) => useRouteBoundOpen(props.path) as unknown as ReactNode) as (props: { path: string }) => ReactNode, { path: first }, en);
      const state = () => mounted.tree as unknown as [boolean, (open: boolean) => void];
      return {
        open: () => state()[0],
        setOpen: (open: boolean) => state()[1](open),
        goTo(path: string) {
          mounted.setProps({ path });
          mounted.render();
        },
      };
    };

    it("keeps the drawer closed after a navigation away and back", () => {
      const v = view("/admin/health");
      v.setOpen(true);
      v.goTo("/admin/health");
      expect(v.open()).toBe(true);
      v.goTo("/admin/hosts");
      expect(v.open()).toBe(false);
      v.goTo("/admin/health");
      expect(v.open()).toBe(false);
    });

    it("keeps it closed over a longer way back, through other pages", () => {
      const v = view("/a");
      v.setOpen(true);
      for (const path of ["/b", "/c", "/a", "/b", "/a"]) {
        v.goTo(path);
        expect(v.open(), path).toBe(false);
      }
    });

    it("opens again from the button on the page it came back to, and then a navigation closes it again", () => {
      const v = view("/a");
      v.setOpen(true);
      v.goTo("/b");
      v.goTo("/a");
      v.setOpen(true);
      v.goTo("/a");
      expect(v.open()).toBe(true);
      v.goTo("/b");
      expect(v.open()).toBe(false);
    });

    it("is not opened by the drawer being closed by hand before the way back", () => {
      const v = view("/a");
      v.setOpen(true);
      v.setOpen(false);
      v.goTo("/b");
      v.goTo("/a");
      expect(v.open()).toBe(false);
    });
  });
});

describe("the shell below lg", () => {
  const h = shell();
  const header = between(h, "<header", "</header>");

  it("starts the top bar with the menu button, before the crumbs", () => {
    expect(header).toMatch(/^<header[^>]*><div class="[^"]*"><div data-sheet="closed"><button /);
    expect(header.indexOf("<button")).toBeLessThan(header.indexOf("CRUMBS"));
    const tag = tagAt(header, header.indexOf("<button"));
    expect(tag).toContain(`aria-label="${en.shell.openMenu}"`);
    expect(en.shell.openMenu).toBe("Open the menu");
  });

  it("is a ghost icon button that only shows below lg, with the focus recipe", () => {
    const classes = classesOf(header, "<button");
    for (const c of ["lg:hidden", "size-8.5", "text-text-2", ...FOCUS_RING.split(/\s+/)]) expect(classes).toContain(c);
    expect(classes).not.toContain("outline-none");
    // The icon is hidden from assistive technology: the button's name is the label.
    expect(between(header, "<button", "</button>")).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it("names the button in both languages", () => {
    expect(shell(itMsgs)).toContain(`aria-label="${itMsgs.shell.openMenu}"`);
    expect(itMsgs.shell.openMenu).toBe("Apri il menu");
  });

  it("hides the aside below lg and shows it from lg", () => {
    const classes = classesOf(h, "<aside");
    for (const c of ["hidden", "lg:flex", "w-60", "shrink-0", "flex-col", "sticky", "top-0", "h-dvh", "border-r", "bg-chrome"]) expect(classes).toContain(c);
    // Only `lg:flex` shows it: a plain `flex` beside `hidden` would show it at every width.
    expect(classes).not.toContain("flex");
  });

  it("holds the sidebar in the sheet's content, under a title that only a screen reader sees", () => {
    const content = between(h, "<div data-sheet-content", "</div></div>");
    expect(content).toContain(`<h2 class="sr-only">${en.shell.navigation}</h2>`);
    expect(content).toContain("<p>SIDE</p>");
    expect(content.indexOf("<h2")).toBeLessThan(content.indexOf("SIDE"));
  });

  it("keeps the sidebar in the aside too, so a wide window still has it", () => {
    const aside = between(h, "<aside", "</aside>");
    expect(aside).toContain("<p>SIDE</p>");
    expect(h.match(/<p>SIDE<\/p>/g)).toHaveLength(2);
  });

  it("still writes one main, with the page inside it", () => {
    expect(h.match(/<main/g)).toHaveLength(1);
    expect(between(h, "<main", "</main>")).toContain("PAGE");
  });

  it("gives the sheet the open state of the hook: closed in static markup, open on the path it was opened on", () => {
    expect(h).toContain('data-sheet="closed"');
    nav.pathname = "/admin/health";
    const open = callHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en, { 0: "/admin/health" });
    const sheet = els(open.tree).find((e) => e.type === Sheet)!;
    expect(sheet.props.open).toBe(true);
    (sheet.props.onOpenChange as (open: boolean) => void)(false);
    expect(open.sets).toEqual([null]);
    const closed = callHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en, { 0: "/admin/hosts" });
    expect(els(closed.tree).find((e) => e.type === Sheet)!.props.open).toBe(false);
  });

  it("names the menu button and the drawer from the texts", () => {
    const { tree } = callHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, itMsgs);
    const text = textOf(tree);
    expect(text).toContain(itMsgs.shell.navigation);
  });
});

/** A stand-in for the `MediaQueryList` of a window: `change(next)` flips `matches` and tells every listener, as a resize does. */
const fakeQuery = (matches = false) => {
  const listeners: ((event: { matches: boolean }) => void)[] = [];
  const mql = {
    matches,
    addEventListener: vi.fn((_type: string, listener: (event: { matches: boolean }) => void) => void listeners.push(listener)),
    removeEventListener: vi.fn((_type: string, listener: (event: { matches: boolean }) => void) => {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    }),
  };
  return {
    mql: mql as unknown as Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">,
    spies: mql,
    listeners,
    change(next: boolean) {
      mql.matches = next;
      for (const listener of [...listeners]) listener({ matches: next });
    },
  };
};

describe("the drawer closes when the window reaches lg", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("calls close once when the query starts to match", () => {
    const query = fakeQuery();
    const close = vi.fn();
    closeWhenWide(query.mql, close);
    expect(query.spies.addEventListener).toHaveBeenCalledTimes(1);
    expect(query.spies.addEventListener.mock.calls[0]![0]).toBe("change");
    query.change(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not call close when the query stops matching", () => {
    const query = fakeQuery(true);
    const close = vi.fn();
    closeWhenWide(query.mql, close);
    query.change(false);
    expect(close).not.toHaveBeenCalled();
  });

  it("returns the function that removes the same listener", () => {
    const query = fakeQuery();
    const close = vi.fn();
    const stop = closeWhenWide(query.mql, close);
    const added = query.spies.addEventListener.mock.calls[0]!;
    stop();
    expect(query.spies.removeEventListener).toHaveBeenCalledTimes(1);
    expect(query.spies.removeEventListener).toHaveBeenCalledWith(added[0], added[1]);
    expect(query.listeners).toHaveLength(0);
    query.change(true);
    expect(close).not.toHaveBeenCalled();
  });

  it("uses the query of Tailwind's lg, which this app does not override", () => {
    expect(source("app/globals.css")).not.toContain("--breakpoint");
    const query = fakeQuery();
    vi.stubGlobal("window", { matchMedia: vi.fn(() => query.mql) });
    mountWithHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en);
    expect((window.matchMedia as ReturnType<typeof vi.fn>).mock.calls).toEqual([["(min-width: 64rem)"]]);
  });

  it("is wired by the shell: it subscribes once, closes an open drawer when the window widens, and unsubscribes on unmount", () => {
    const query = fakeQuery();
    vi.stubGlobal("window", { matchMedia: vi.fn(() => query.mql) });
    nav.pathname = "/admin/health";
    const shellMount = mountWithHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en);
    const sheetOf = () => els(shellMount.tree).find((e) => e.type === Sheet)!;
    // The drawer is opened below lg, and the shell renders again: neither renders a new subscription.
    (sheetOf().props.onOpenChange as (open: boolean) => void)(true);
    shellMount.render();
    shellMount.render();
    expect(sheetOf().props.open).toBe(true);
    expect(window.matchMedia).toHaveBeenCalledTimes(1);
    expect(query.spies.addEventListener).toHaveBeenCalledTimes(1);
    expect(query.spies.removeEventListener).not.toHaveBeenCalled();
    // The window reaches lg: the drawer is closed.
    query.change(true);
    shellMount.render();
    expect(sheetOf().props.open).toBe(false);
    expect(window.matchMedia).toHaveBeenCalledTimes(1);
    shellMount.unmount();
    expect(query.spies.removeEventListener).toHaveBeenCalledTimes(1);
    expect(query.listeners).toHaveLength(0);
  });
});

describe("the drawer closes on a click on any link in it", () => {
  /** What a click on an element looks like to the handler: `closest` answers for the selectors the element is inside of. A plain click is the main button with no key held. */
  const clickOn = (inside: string[], click: Record<string, unknown> = {}) => ({
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...click,
    target: { closest: (selector: string) => (inside.includes(selector) ? {} : null) },
  });
  const mountOpen = () => {
    nav.pathname = "/admin/health";
    return callHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en, { 0: "/admin/health" });
  };
  const contentOf = (tree: ReturnType<typeof mountOpen>["tree"]) => els(tree).find((e) => e.type === SheetContent)!;

  afterEach(() => {
    nav.pathname = "/admin/health";
  });

  it("has one click handler, on the content of the sheet", () => {
    const { tree } = mountOpen();
    expect(typeof contentOf(tree).props.onClick).toBe("function");
    expect(els(tree).filter((e) => e.type === SheetContent)).toHaveLength(1);
  });

  it("closes when the click is on a link (an a with an href), or on something inside one", () => {
    const run = mountOpen();
    (contentOf(run.tree).props.onClick as (event: unknown) => void)(clickOn(["a[href]"]));
    expect(run.sets).toEqual([null]);
  });

  it("closes for a link to the page that is already open, which a change of path would never close", () => {
    // The path is the one the drawer was opened on: the route-bound state has nothing to react to, so the click must close it.
    const run = mountOpen();
    expect(els(run.tree).find((e) => e.type === Sheet)!.props.open).toBe(true);
    (contentOf(run.tree).props.onClick as (event: unknown) => void)(clickOn(["a[href]"]));
    expect(run.sets).toEqual([null]);
  });

  it("stays open for a click that is not on a link: a button, the search field, the padding", () => {
    const run = mountOpen();
    for (const inside of [[], ["button"], ["input"]]) (contentOf(run.tree).props.onClick as (event: unknown) => void)(clickOn(inside));
    expect(run.sets).toEqual([]);
  });

  it("stays open for a click that opens the link elsewhere and leaves this page where it is", () => {
    const run = mountOpen();
    const click = contentOf(run.tree).props.onClick as (event: unknown) => void;
    for (const how of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }, { defaultPrevented: true }]) {
      click(clickOn(["a[href]"], how));
    }
    expect(run.sets).toEqual([]);
  });

  it("still closes for a plain click on the main button, after those that stayed", () => {
    const run = mountOpen();
    const click = contentOf(run.tree).props.onClick as (event: unknown) => void;
    click(clickOn(["a[href]"], { ctrlKey: true }));
    click(clickOn(["a[href]"], { button: 1 }));
    expect(run.sets).toEqual([]);
    click(clickOn(["a[href]"]));
    expect(run.sets).toEqual([null]);
  });

  it("asks for a link by its href, so an anchor that is not a link does not count", () => {
    const text = source("components/layout/app-shell.tsx");
    expect(text).toContain('closest("a[href]")');
  });
});

describe("the shell's drawer after a way back to the page it was opened on", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    nav.pathname = "/admin/health";
  });

  it("stays closed when the page comes back to the path the drawer was opened on", () => {
    vi.stubGlobal("window", { matchMedia: vi.fn(() => fakeQuery().mql) });
    nav.pathname = "/admin/health";
    const shellMount = mountWithHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en);
    const sheetOf = () => els(shellMount.tree).find((e) => e.type === Sheet)!;
    (sheetOf().props.onOpenChange as (open: boolean) => void)(true);
    shellMount.render();
    expect(sheetOf().props.open).toBe(true);
    // A link in the drawer, then the Back button: the shell stays mounted in the layout and only the path changes.
    nav.pathname = "/admin/hosts";
    shellMount.render();
    expect(sheetOf().props.open).toBe(false);
    nav.pathname = "/admin/health";
    shellMount.render();
    expect(sheetOf().props.open).toBe(false);
  });
});

describe("a pick in the search closes the drawer, whether or not the path changes", () => {
  const row = (id: string, href: string): SearchItem => ({ id, label: id, detail: null, href, group: "pages" });
  const ROWS = { hash: row("user", "/admin/users#user-u1"), page: row("hosts", "/admin/hosts"), here: row("health", "/admin/health") };

  /** The shell inside a search provider, as the layouts nest them, on `pathname`, with the drawer open and the way each side is wired counted. */
  const mountLayout = (pathname: string, { open = true } = {}) => {
    nav.pathname = pathname;
    nav.pushed = [];
    vi.stubGlobal("window", { matchMedia: vi.fn(() => fakeQuery().mql), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
    const provider = mountWithHooks(SearchProvider as (p: { items: SearchItem[]; children: ReactNode }) => ReactNode, { items: Object.values(ROWS), children: null }, en);
    const given = (els(provider.tree)[0]!.props as unknown as { value: NonNullable<typeof search.value> }).value;
    const watching = { now: 0, ever: 0 };
    search.value = {
      ...given,
      watchPick: (listener) => {
        watching.now++;
        watching.ever++;
        const stop = given.watchPick(listener);
        return () => {
          watching.now--;
          stop();
        };
      },
    };
    const shell = mountWithHooks(AppShell, { sidebar: null, breadcrumb: null, children: null }, en);
    const sheet = () => els(shell.tree).find((e) => e.type === Sheet)!;
    if (open) {
      (sheet().props.onOpenChange as (open: boolean) => void)(true);
      shell.render();
      expect(sheet().props.open).toBe(true);
    }
    const dialog = () => els(provider.tree).find((e) => e.type === Dialog)!.props as { onOpenChange: (open: boolean) => void };
    const panel = () => els(provider.tree).find((e) => e.type === SearchPanel)!.props as unknown as Parameters<typeof SearchPanel>[0];
    return {
      shell,
      watching,
      drawerOpen: () => sheet().props.open,
      /** A pick, and the render that follows it in the browser, in the shell as in the search. */
      pick(item: SearchItem) {
        panel().onPick(item);
        shell.render();
        provider.render();
      },
      /** The search closed without a pick, as Escape does. */
      dismiss() {
        dialog().onOpenChange(false);
        shell.render();
        provider.render();
      },
    };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    search.value = null;
    nav.pathname = "/admin/health";
    nav.pushed = [];
  });

  it("closes for a pick to a place on the page that is already open, which changes no path", () => {
    const layout = mountLayout("/admin/users");
    layout.pick(ROWS.hash);
    expect(nav.pushed).toEqual(["/admin/users#user-u1"]);
    expect(nav.pathname).toBe("/admin/users");
    expect(layout.drawerOpen()).toBe(false);
  });

  it("closes for a pick to the page itself", () => {
    const layout = mountLayout("/admin/health");
    layout.pick(ROWS.here);
    expect(layout.drawerOpen()).toBe(false);
  });

  it("closes for a pick to another page, as it does with the path", () => {
    const layout = mountLayout("/admin/health");
    layout.pick(ROWS.page);
    expect(nav.pathname).toBe("/admin/hosts");
    expect(layout.drawerOpen()).toBe(false);
  });

  it("leaves a closed drawer closed: a pick from the top bar's search is what it was", () => {
    const layout = mountLayout("/admin/users", { open: false });
    expect(layout.drawerOpen()).toBe(false);
    layout.pick(ROWS.hash);
    expect(nav.pushed).toEqual(["/admin/users#user-u1"]);
    expect(layout.drawerOpen()).toBe(false);
  });

  it("stays open when the search is closed without a pick", () => {
    const layout = mountLayout("/admin/users");
    layout.dismiss();
    expect(nav.pushed).toEqual([]);
    expect(layout.drawerOpen()).toBe(true);
  });

  it("listens once, however often the shell renders, and stops when it goes", () => {
    const layout = mountLayout("/admin/users");
    layout.shell.render();
    layout.shell.render();
    expect(layout.watching).toEqual({ now: 1, ever: 1 });
    layout.shell.unmount();
    expect(layout.watching.now).toBe(0);
  });
});

describe("the sheet's recipe", () => {
  const text = source("components/ui/sheet.tsx");
  /** The classes written in the string literals of one part, from its opening tag to its `{...props}`. */
  const classNameOf = (part: string) => {
    const from = text.indexOf(`<DialogPrimitive.${part}`);
    expect(from, part).toBeGreaterThan(-1);
    const written = [...text.slice(from, text.indexOf("{...props}", from)).matchAll(/"([^"]*)"/g)].map((found) => found[1]!);
    return written.join(" ").split(/\s+/);
  };

  it("is a client component built on the Radix dialog, as the dialog is", () => {
    expect(text.startsWith('"use client";')).toBe(true);
    expect(text).toContain('import { Dialog as DialogPrimitive } from "radix-ui";');
    expect(text).toMatch(/const Sheet = DialogPrimitive\.Root;/);
    expect(text).toMatch(/const SheetTrigger = DialogPrimitive\.Trigger;/);
    expect(text).toMatch(/const SheetTitle = React\.forwardRef/);
    const exported = /export \{([^}]*)\}/.exec(text)?.[1] ?? "";
    for (const name of ["Sheet", "SheetTrigger", "SheetContent", "SheetTitle"]) expect(exported, name).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it("makes the content a 288 px panel on the chrome ground, at most 85% of the screen, hidden from lg", () => {
    const content = classNameOf("Content");
    for (const c of ["bg-chrome", "border-r", "shadow-lg", "w-72", "max-w-[85vw]", "h-dvh", "lg:hidden", "fixed", "inset-y-0", "left-0", "z-50", "flex", "flex-col"])
      expect(content, c).toContain(c);
  });

  it("makes the overlay the overlay token, hidden from lg", () => {
    const overlay = classNameOf("Overlay");
    for (const c of ["fixed", "inset-0", "z-50", "bg-overlay", "lg:hidden"]) expect(overlay, c).toContain(c);
  });

  it("gives the overlay the panel's 200 ms, and only when motion is welcome", () => {
    expect(classNameOf("Overlay")).toContain("motion-safe:duration-200");
    expect(classNameOf("Overlay")).not.toContain("duration-200");
    expect(classNameOf("Content")).toContain("duration-200");
  });

  it("moves only under prefers-reduced-motion: no-preference", () => {
    const moving = text.match(/\S*(?:animate-in|animate-out|slide-in-from-left|slide-out-to-left|fade-in-0|fade-out-0)\S*/g) ?? [];
    expect(moving.length).toBeGreaterThanOrEqual(6);
    for (const c of moving) expect(c.startsWith("motion-safe:"), c).toBe(true);
    for (const [state, c] of [["open", "animate-in"], ["open", "slide-in-from-left"], ["closed", "animate-out"], ["closed", "slide-out-to-left"]] as const)
      expect(text, c).toContain(`motion-safe:data-[state=${state}]:${c}`);
  });

  it("has a close button named from the texts and drawn with the focus recipe", () => {
    const close = text.slice(text.indexOf("<DialogPrimitive.Close"), text.indexOf("</DialogPrimitive.Close>"));
    expect(close).toContain("aria-label={m.common.close}");
    expect(close).toContain("FOCUS_RING");
    expect(close).toContain("aria-hidden");
    expect(text).toContain('import { FOCUS_RING } from "@/components/ui/focus";');
    expect(text).toContain('import { useMessages } from "@/i18n/provider";');
  });

  it("keeps Radix's own focus and dismiss behaviour", () => {
    for (const banned of ["outline-none", "bg-muted", "accent-foreground", "modal={false}", "forceMount", "onCloseAutoFocus", "dark:"]) expect(text, banned).not.toContain(banned);
    expect(text).not.toMatch(/(?<![\w-])text-(?:xs|sm|base|lg|\[\d[^\]]*\])(?![\w-])/);
  });
});

describe("only the overlays carry a shadow", () => {
  it.each([
    "components/layout/app-shell.tsx",
    "components/layout/breadcrumb.tsx",
    "components/layout/admin-shell.tsx",
    "components/layout/sidebar-nav.tsx",
    "components/layout/nav-row.tsx",
    "components/layout/sidebar-footer.tsx",
    "components/layout/account-menu.tsx",
    "components/customer/account-switcher.tsx",
    "components/customer/customer-breadcrumb.tsx",
    "components/customer/customer-sidebar.tsx",
    "components/shared/language-switch.tsx",
    "components/shared/theme-menu.tsx",
  ])("%s carries no shadow", (file) => {
    expect(source(file)).not.toMatch(SHADOW);
  });

  it("the sheet does, because the drawer floats above the page", () => {
    expect(source("components/ui/sheet.tsx")).toMatch(SHADOW);
  });
});
