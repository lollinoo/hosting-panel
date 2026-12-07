// The account page (DESIGN.md, "Account pages"): a page header with a sentence under it, then one panel for each section
// (password, two-step verification, language), 24 px apart, at a form's width from the page's left edge, with no way back
// of its own. The language is a labelled select that saves when it changes, as the two words did.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const session = vi.hoisted(() => ({ csrfToken: "csrf", user: { isServerAdmin: false, mustChangePassword: false } }));
const me = vi.hoisted(() => ({ current: { user: { totpEnabled: false } } as unknown }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async () => ({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => session }));
vi.mock("@/lib/server-api", () => ({ fetchServerMe: async () => me.current }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => router,
  usePathname: () => "/account",
  useParams: () => ({}),
}));

import AccountPage, { generateMetadata } from "@/app/(customer)/account/page";
import { AccountLanguagePanel } from "@/components/account/language-panel";
import { NativeSelect } from "@/components/ui/native-select";
import type { Messages } from "@/i18n";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";
import { callHooks, els } from "./hook-runtime";

const locales = [
  ["en", en],
  ["it", itMsgs],
] as const;
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const markup = (m: Messages, child: ReactNode) =>
  decode(renderToStaticMarkup(createElement(I18nProvider, { locale: m === en ? "en" : "it", messages: m, children: child })));
const page = async (m: Messages) => {
  locale.current = m === en ? "en" : "it";
  return markup(m, await AccountPage());
};
const tags = (h: string, tag: string) => [...h.matchAll(new RegExp(`<${tag}[\\s>][^>]*>(.*?)</${tag}>`, "g"))].map((x) => x[1]!.replace(/<[^>]*>/g, ""));

beforeEach(() => {
  locale.current = "en";
  me.current = { user: { totpEnabled: false } };
  router.refresh.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe.each(locales)("the account page (%s)", (_l, m) => {
  it("has one h1, its sentence under it, and one panel for each section", async () => {
    const h = await page(m);
    expect(tags(h, "h1")).toEqual([m.account.title]);
    expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${m.account.subtitle}</p>`);
    expect(tags(h, "h2")).toEqual([m.account.passwordTitle, m.account.totpTitle, m.account.languageTitle]);
    expect(h.match(/<section /g)).toHaveLength(3);
  });

  it("has no way back of its own and no card", async () => {
    const h = await page(m);
    expect(h).not.toMatch(/←|>Back<|>Indietro</);
    expect(h).not.toContain('href="/"');
    expect(h).not.toContain("<h3");
  });

  it("sits at a form's width on the left, its sections 24 px apart", async () => {
    const h = await page(m);
    expect(h).toMatch(/^<div class="[^"]*\bmax-w-3xl\b[^"]*\bspace-y-6\b[^"]*"><header/);
    expect(h).not.toMatch(/^<div class="[^"]*\bmx-auto\b/);
  });

  it("puts the password button at the form's end, at its own width", async () => {
    const h = await page(m);
    const button = new RegExp(`<div class="flex justify-end"><button class="([^"]*)" type="submit">${m.account.changePasswordSubmit}</button></div>`).exec(h);
    expect(button).not.toBeNull();
    expect(button![1]!.split(/\s+/)).not.toContain("w-full");
  });

  it("starts the two-step verification from the panel's header, with its icon", async () => {
    const h = await page(m);
    const totp = h.slice(h.indexOf(`>${m.account.totpTitle}</h2>`));
    // The cut ends where the body opens, so a start button moved into the body fails here.
    expect(totp).toContain('<div class="[&_tr');
    const header = totp.slice(0, totp.indexOf('<div class="[&_tr'));
    expect(header).toMatch(new RegExp(`<button class="[^"]*" type="button"><svg[^>]*lucide-smartphone[^>]*>.*?</svg>${m.account.totpStart}</button>`));
    expect(totp.slice(header.length, totp.indexOf("</section>"))).not.toContain(m.account.totpStart);
  });

  it("has a body when the two-step state is off: its sentence is the first line, not the description", async () => {
    const h = await page(m);
    const totp = h.slice(h.indexOf(`>${m.account.totpTitle}</h2>`));
    const section = totp.slice(0, totp.indexOf("</section>"));
    const body = section.slice(section.indexOf('<div class="[&_tr'));
    expect(body).toMatch(new RegExp(`^<div class="[^"]*">\\s*<div class="space-y-4 p-5"><p class="text-body text-muted">${m.account.totpOffHint}</p>`));
    expect(section.slice(0, section.indexOf('<div class="[&_tr'))).not.toContain(m.account.totpOffHint);
    // With a body the header keeps its rule.
    expect(h).toMatch(new RegExp(`<div class="flex flex-col items-start gap-4 sm:flex-row border-b px-5 py-3.5 [^"]*"><div class="min-w-0 sm:flex-1"><h2 [^>]*>${m.account.totpTitle}</h2>`));
  });

  it("says so in the panel when the two-step state cannot be read", async () => {
    me.current = null;
    const h = await page(m);
    expect(tags(h, "h2")).toEqual([m.account.passwordTitle, m.account.totpTitle, m.account.languageTitle]);
    expect(h).toContain(`role="alert"`);
    expect(h).toContain(m.account.loadError);
    expect(h).not.toContain(m.account.totpStart);
  });

  it("has the language as a labelled select in its own words, the one in force chosen", async () => {
    const h = await page(m);
    expect(h).toMatch(new RegExp(`<label[^>]*for="(account-language)"[^>]*>${m.account.languageLabel}</label>`));
    // The panel is named "Language", the field "Panel language": two different words.
    expect(m.account.languageLabel).not.toBe(m.account.languageTitle);
    const select = /<select[^>]*id="account-language"[^>]*>(.*?)<\/select>/.exec(h);
    expect(select).not.toBeNull();
    const options = [...select![1]!.matchAll(/<option value="(it|en)" lang="(?:it|en)"([^>]*)>([^<]*)<\/option>/g)].map((x) => [x[1], x[3], /selected/.test(x[2]!)]);
    expect(options).toEqual([
      ["it", "Italiano", m === itMsgs],
      ["en", "English", m === en],
    ]);
    // The two words of the sign-in cards are not here.
    expect(h).not.toContain("aria-pressed");
  });
});

describe("the account page's tab", () => {
  it("is titled with the page's name, then the panel's", async () => {
    expect(await generateMetadata()).toEqual({ title: { absolute: "My account - Studio Rossi" } });
    locale.current = "it";
    expect(await generateMetadata()).toEqual({ title: { absolute: "Il mio account - Studio Rossi" } });
  });
});

describe.each(locales)("the language select (%s)", (_l, m) => {
  const other = m === en ? "it" : "en";
  const answer = (status: number, body: unknown = {}) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const choose = async (value: string) => {
    const { tree, sets } = callHooks(AccountLanguagePanel, { csrfToken: "csrf" }, m);
    const select = els(tree).find((e) => e.type === NativeSelect)!;
    expect(select.props.value).toBe(m === en ? "en" : "it");
    (select.props.onChange as (e: unknown) => void)({ target: { value } });
    // The change starts the save and returns; the answer, and what the select does with it, come a few ticks later.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return sets;
  };

  it("saves the other language when it changes, with the request the two words sent, then reloads", async () => {
    const fetchMock = answer(200);
    await choose(other);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/account/locale", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": "csrf" },
      body: JSON.stringify({ locale: other }),
    });
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for the language already in force", async () => {
    const fetchMock = answer(200);
    await choose(m === en ? "en" : "it");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("says to reload for a stale token, and keeps the general text for any other refusal, without reloading", async () => {
    const stale = { error: { code: "PERMISSION_DENIED", message: "x", details: [{ field: "X-CSRF-Token", message: "x", reason: "csrf_token_stale" }] } };
    answer(403, stale);
    expect(await choose(other)).toContain(m.errors.csrfStale);
    answer(403, { error: { code: "PERMISSION_DENIED", message: "x" } });
    expect(await choose(other)).toContain(m.errors.generic);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
