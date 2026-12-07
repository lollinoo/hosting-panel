// The sidebar footer (DESIGN.md, "The shell"): the account menu, the theme menu and the language menu in one row, and the
// line that shows a refused language change. The menus render their items inline here, because the real dropdown renders
// only its trigger on the server.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Link from "next/link";
import type { Messages } from "@/i18n";
import { errorMessage } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { CSRF_STALE_CODE } from "@/lib/csrf-stale";
import { FOCUS_RING } from "@/components/ui/focus";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/admin/health",
}));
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
    DropdownMenuSeparator: () => null,
    DropdownMenuRadioGroup: part(),
    DropdownMenuRadioItem: part(),
  };
});

import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { initials } from "@/lib/initials";
import { AccountMenu } from "@/components/layout/account-menu";
import { SidebarFooter } from "@/components/layout/sidebar-footer";
import { LanguageMenu, useLanguageChoice, type LanguageChoice } from "@/components/shared/language-switch";
import { ThemeMenu } from "@/components/shared/theme-menu";
import { callHooks, els, textOf } from "./hook-runtime";

const GUARD_MESSAGE = "Token CSRF non valido o non corrispondente";
/** What the BFF guard answers for a token that is not the session's (bff-guard.ts). */
const STALE = {
  error: { code: "PERMISSION_DENIED", message: GUARD_MESSAGE, details: [{ field: "X-CSRF-Token", message: GUARD_MESSAGE, reason: "csrf_token_stale" }] },
};

const html = (m: Messages, child: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child }));

const unescape = (value: string) => value.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
/** The opening tag of the first element in the markup that carries the attribute. */
const tagWith = (markup: string, attribute: string) => {
  const found = new RegExp(`<[a-z]+\\s[^>]*${attribute}[^>]*>`).exec(markup);
  if (!found) throw new Error(`no element with ${attribute}`);
  return unescape(found[0]);
};

/** What a pattern captures in the text (index 0 is the whole match), or a failure when it does not match. */
const capture = (pattern: RegExp, text: string): string[] => {
  const found = pattern.exec(text);
  if (!found) throw new Error(`no match for ${pattern}`);
  return found.map((part) => part ?? "");
};
/** The classes of an element's `class="..."`, given its opening tag or the captured list. */
const classList = (value: string) => value.split(/\s+/);

const account = { name: "Maria Rossi", email: "maria@example.com", role: "Administrator", csrfToken: "csrf", notifications: false };
const footer = { name: "Maria Rossi", email: "maria@example.com", csrfToken: "csrf" } as const;

afterEach(() => vi.unstubAllGlobals());

describe("initials", () => {
  it.each([
    ["Maria Rossi", "MR"],
    ["  anna   de  luca ", "AL"],
    ["maria", "M"],
    ["Élodie Durand", "ÉD"],
    ["😀 Bianchi", "😀B"],
    ["", "?"],
    ["   ", "?"],
  ])("reads %j as %j", (name, want) => {
    expect(initials(name)).toBe(want);
  });

  it("capitalises with toUpperCase, not with the machine's locale, so a Turkish setting does not turn an i into a dotted capital", () => {
    const locale = vi.spyOn(String.prototype, "toLocaleUpperCase").mockImplementation(() => "LOCALE");
    try {
      expect(initials("irma ilaria")).toBe("II");
      expect(locale).not.toHaveBeenCalled();
    } finally {
      locale.mockRestore();
    }
  });
});

describe("the account menu trigger", () => {
  const markup = html(en, createElement(AccountMenu, account));
  const trigger = tagWith(markup, 'aria-label="Account menu: Maria Rossi"');

  it("is a button named after the account", () => {
    expect(trigger.startsWith("<button")).toBe(true);
    expect(html(itMsgs, createElement(AccountMenu, account))).toContain('aria-label="Menu account: Maria Rossi"');
  });

  it("takes the remaining width, keeps its focus ring and never turns the outline off", () => {
    const classes = classList(capture(/class="([^"]*)"/, trigger)[1]!);
    for (const c of ["min-w-0", "flex-1", "hover:bg-hover", ...FOCUS_RING.split(" ")]) expect(classes, c).toContain(c);
    expect(trigger).not.toContain("outline-none");
  });

  it("holds the initials in a round hidden avatar, the name and the role", () => {
    const body = capture(/<button[^>]*aria-label="Account menu: Maria Rossi"[^>]*>(.*?)<\/button>/s, markup)[1]!;
    const avatar = capture(/<span aria-hidden="true" class="([^"]*)">MR<\/span>/, body)[1]!;
    for (const c of ["size-8", "rounded-full", "bg-accent-soft", "text-accent", "text-label"]) expect(classList(avatar), c).toContain(c);
    const name = capture(/<span title="Maria Rossi" class="([^"]*)">Maria Rossi<\/span>/, body)[1]!;
    for (const c of ["truncate", "text-body", "font-medium"]) expect(classList(name), c).toContain(c);
    const role = capture(/<span title="Administrator" class="([^"]*)">Administrator<\/span>/, body)[1]!;
    for (const c of ["truncate", "text-caption", "text-muted-2"]) expect(classList(role), c).toContain(c);
  });

  it("gives the role line its full text as a title, as the name has, so a role or a customer's name that is cut can be read", () => {
    const body = capture(/<button[^>]*aria-label="Account menu: Maria Rossi"[^>]*>(.*?)<\/button>/s, markup)[1]!;
    const role = capture(/<span title="Administrator" class="([^"]*)">Administrator<\/span>/, body)[1]!;
    expect(classList(role)).toContain("truncate");
    const customer = html(en, createElement(AccountMenu, { ...account, role: "Example Furniture & Sons" }));
    expect(unescape(customer)).toContain('<span title="Example Furniture & Sons" class="truncate text-caption text-muted-2">Example Furniture & Sons</span>');
  });

  it("shows no role line when there is no role", () => {
    const body = html(en, createElement(AccountMenu, { ...account, role: null }));
    expect(body).not.toContain("text-caption");
  });
});

describe("the account menu items", () => {
  /** The items in order: a label as `label <text>`, a link as `<href> <text>`, a separator as `---`, any other item by its text. */
  const sequence = (props: Parameters<typeof AccountMenu>[0], m: Messages = en) => {
    const { tree } = callHooks(AccountMenu, props, m);
    return els(tree)
      .filter((e) => e.type === DropdownMenuLabel || e.type === DropdownMenuItem || e.type === DropdownMenuSeparator)
      .map((e) => {
        if (e.type === DropdownMenuSeparator) return "---";
        if (e.type === DropdownMenuLabel) return `label ${textOf(e)}`;
        const link = els(e).find((x) => x.type === Link);
        return link ? `${link.props.href} ${textOf(link)}` : textOf(e);
      });
  };

  it("are the e-mail, the account, the notifications of a customer, a separator and sign out", () => {
    expect(sequence({ ...account, notifications: true })).toEqual([
      "label maria@example.com",
      `/account ${en.shell.account}`,
      `/account/notifications ${en.shell.notifications}`,
      "---",
      en.common.logout,
    ]);
  });

  it("leave out the e-mail when there is none, and the notifications when they are off", () => {
    expect(sequence({ ...account, email: undefined })).toEqual([`/account ${en.shell.account}`, "---", en.common.logout]);
  });

  it("are written in the language of the page", () => {
    expect(sequence({ ...account, notifications: true }, itMsgs).slice(1)).toEqual([
      `/account ${itMsgs.shell.account}`,
      `/account/notifications ${itMsgs.shell.notifications}`,
      "---",
      itMsgs.common.logout,
    ]);
  });

  it("open upwards from the person, 224 px wide", () => {
    const { tree } = callHooks(AccountMenu, account, en);
    const content = els(tree).find((e) => e.type === DropdownMenuContent)!;
    expect(content.props.align).toBe("start");
    expect(content.props.side).toBe("top");
    expect((content.props.className as string).split(/\s+/)).toContain("w-56");
  });

  it("signs out with the CSRF token, then goes to the sign-in page", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const assign = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { assign } });
    const { tree } = callHooks(AccountMenu, account, en);
    const logout = els(tree).find((e) => e.type === DropdownMenuItem && textOf(e) === en.common.logout)!;
    await (logout.props.onSelect as () => Promise<void>)();
    expect(fetchMock).toHaveBeenCalledWith("/api/session/logout", { method: "POST", headers: { "X-CSRF-Token": "csrf" } });
    expect(assign).toHaveBeenCalledWith("/login");
  });
});

describe("the language menu", () => {
  const choice = (locale: "it" | "en"): LanguageChoice => ({ locale, busy: false, failed: null, choose: vi.fn(async () => {}) });

  it("shows the language in English on a button named after it", () => {
    const markup = html(en, createElement(LanguageMenu, { choice: choice("en") }));
    const trigger = tagWith(markup, 'aria-label="Language: English"');
    expect(trigger.startsWith("<button")).toBe(true);
    expect(trigger).toContain('title="Language: English"');
    expect(classList(capture(/class="([^"]*)"/, trigger)[1]!)).toContain("h-8");
    expect(/<button[^>]*>EN<\/button>/.test(markup)).toBe(true);
  });

  it("shows the language in Italian", () => {
    const markup = html(itMsgs, createElement(LanguageMenu, { choice: choice("it") }));
    expect(markup).toContain('aria-label="Lingua: Italiano"');
    expect(/<button[^>]*>IT<\/button>/.test(markup)).toBe(true);
  });

  it("offers the two languages, each in its own, with the current one checked", () => {
    const { tree } = callHooks(LanguageMenu, { choice: choice("en") }, en);
    const items = els(tree).filter((e) => e.type === DropdownMenuRadioItem);
    expect(items.map((e) => [e.props.lang, e.props.value, textOf(e)])).toEqual([
      ["it", "it", "Italiano"],
      ["en", "en", "English"],
    ]);
    expect(els(tree).find((e) => e.type === DropdownMenuRadioGroup)!.props.value).toBe("en");
  });

  it("chooses the language that is picked", () => {
    const picked = choice("en");
    const { tree } = callHooks(LanguageMenu, { choice: picked }, en);
    (els(tree).find((e) => e.type === DropdownMenuRadioGroup)!.props.onValueChange as (v: string) => void)("it");
    expect(picked.choose).toHaveBeenCalledWith("it");
  });

  it("is off while a choice is being saved, and on otherwise", () => {
    // The `disabled` attribute itself: the button's `disabled:` classes are in its class list either way.
    const trigger = (busy: boolean) => tagWith(html(en, createElement(LanguageMenu, { choice: { ...choice("en"), busy } })), 'aria-label="Language: English"');
    expect(trigger(true)).toMatch(/\sdisabled=""/);
    expect(trigger(false)).not.toMatch(/\sdisabled=/);
  });
});

describe("a language choice refused as stale", () => {
  it("sends the CSRF token and says to reload the page", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(STALE), { status: 403, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { tree, sets } = callHooks(
      ((p: { csrfToken: string }) => useLanguageChoice(p.csrfToken)) as unknown as (p: { csrfToken: string }) => ReactNode,
      { csrfToken: "csrf" },
      en,
    );
    await (tree as unknown as LanguageChoice).choose("it");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; headers: Record<string, string> }];
    expect(url).toBe("/api/account/locale");
    expect(init.method).toBe("PATCH");
    expect(init.headers["X-CSRF-Token"]).toBe("csrf");
    expect(sets).toContain(errorMessage(en, CSRF_STALE_CODE));
  });
});

describe("the footer", () => {
  it("shows a refused language change above the row, as an alert", () => {
    // Slot 0 is `busy` and slot 1 is `failed`: the footer's only state hook is the language choice.
    const { tree } = callHooks(SidebarFooter, { ...footer, who: "admin" }, en, { 1: "Refused" });
    const found = capture(/<p role="alert" class="([^"]*)">([^<]*)<\/p>/, html(en, tree as ReactElement));
    expect(classList(found[1]!)).toContain("text-destructive");
    expect(found[2]).toBe("Refused");
  });

  it("opens the theme menu upwards and ends it at the button's right edge, as the language menu does", () => {
    const { tree } = callHooks(SidebarFooter, { ...footer, who: "admin" }, en);
    const theme = els(tree).find((e) => e.type === ThemeMenu)!;
    expect(theme.props.side).toBe("top");
    const { tree: languageTree } = callHooks(LanguageMenu, { choice: { locale: "en", busy: false, failed: null, choose: vi.fn(async () => {}) } }, en);
    const language = els(languageTree).find((e) => e.type === DropdownMenuContent)!;
    expect(language.props.side).toBe("top");
    expect(language.props.align).toBe("end");
  });

  it("shows no alert when nothing was refused", () => {
    const { tree } = callHooks(SidebarFooter, { ...footer, who: "admin" }, en);
    expect(html(en, tree as ReactElement)).not.toContain('role="alert"');
  });

  it("names an administrator by the role, and gives them no notifications link", () => {
    const markup = html(en, createElement(SidebarFooter, { ...footer, who: "admin" }));
    expect(markup).toContain(en.shell.roleAdmin);
    expect(markup).toContain(`href="/account"`);
    expect(markup).not.toContain("/account/notifications");
    expect(html(itMsgs, createElement(SidebarFooter, { ...footer, who: "admin" }))).toContain(itMsgs.shell.roleAdmin);
  });

  it("names a customer by the customer, and gives them the notifications link", () => {
    const markup = html(en, createElement(SidebarFooter, { ...footer, who: "customer", customerName: "Example Furniture" }));
    expect(markup).toContain("Example Furniture");
    expect(markup).not.toContain(en.shell.roleAdmin);
    expect(markup).toContain('href="/account/notifications"');
  });

  it("shows no role line for a customer without a name", () => {
    const markup = html(en, createElement(SidebarFooter, { ...footer, who: "customer", customerName: null }));
    expect(markup).not.toContain("text-caption");
    expect(markup).not.toContain(en.shell.roleAdmin);
  });

  it.each(["admin", "customer"] as const)("holds the person, the theme and the language, in that order, for the %s", (who) => {
    const markup = html(en, createElement(SidebarFooter, { ...footer, who }));
    const at = (label: string) => markup.indexOf(`aria-label="${label}"`);
    expect(at("Account menu: Maria Rossi")).toBeGreaterThan(-1);
    expect(at("Theme: System")).toBeGreaterThan(at("Account menu: Maria Rossi"));
    expect(at("Language: English")).toBeGreaterThan(at("Theme: System"));
  });
});

describe("the footer files", () => {
  it("use the type scale, tokens and borders only", () => {
    const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
    const src = path.resolve(__dirname, "../src");
    for (const file of ["components/layout/account-menu.tsx", "components/layout/sidebar-footer.tsx", "lib/initials.ts"]) {
      const text = fs.readFileSync(path.join(src, file), "utf-8");
      expect(text, file).not.toMatch(/text-(sm|xs)\b|text-\[\d+px\]/);
      expect(text, file).not.toMatch(SHADOW);
      expect(text, file).not.toContain("outline-none");
    }
  });
});
