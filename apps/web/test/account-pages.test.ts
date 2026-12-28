// The account catalog opens a drawer for each action. Changing language saves immediately.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const session = vi.hoisted(() => ({ csrfToken: "csrf", activeOrgId: "org_1", user: { isServerAdmin: false, mustChangePassword: false } }));
const me = vi.hoisted(() => ({ current: { user: { totpEnabled: false } } as unknown }));
const requests = vi.hoisted(() => ({ current: [] as unknown[] }));
const request = vi.hoisted(() => ({ current: null as unknown }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/upstream", () => ({
  fetchUpstream: async () => ({ ok: true, status: 200, data: { data: { name: "Studio Rossi", accent: "blue" } } }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => session }));
vi.mock("@/lib/server-api", () => ({ fetchServerMe: async () => me.current, serverGet: async (path: string) => ({ ok: true, data: path === "v1/me/change-requests" ? requests.current : request.current }) }));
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
  me.current = { user: { name: "Anna", email: "anna@example.test", totpEnabled: false }, memberships: [] };
  request.current = null;
  requests.current = [];
  router.refresh.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe.each(locales)("the account page (%s)", (_l, m) => {
  it("has one h1, its sentence under it, and the security & preferences catalog section", async () => {
    const h = await page(m);
    expect(tags(h, "h1")).toEqual([m.account.title]);
    expect(h).toContain(`<p class="mt-1.5 max-w-[68ch] text-subtitle text-muted">${m.account.subtitle}</p>`);
    expect(tags(h, "h2")).toEqual([m.account.catalog.sectionTitle, m.account.requests.mine]);
    expect(tags(h, "h3")).toEqual([m.account.details.profile, m.account.details.email, m.account.languageTitle, m.account.passwordTitle, m.account.totpTitle]);
    expect(h.match(/<section /g)).toHaveLength(2);
  });

  it("has no way back of its own", async () => {
    const h = await page(m);
    expect(h).not.toMatch(/←|>Back<|>Indietro</);
    expect(h).not.toContain('href="/"');
  });

  it("shows current profile details, email, password and 2FA actions", async () => {
    const h = await page(m);
    expect(h).toMatch(/^<div class="[^"]*\bspace-y-6\b[^"]*"><header/);
    expect(h).toContain(m.account.catalog.changePassword);
    expect(h).toContain(m.account.catalog.enableTotp);
    expect(h).toContain(m.account.requests.request);
    expect(h).toContain(m.account.languageLabel);
    expect(h).toContain("Anna");
    expect(h).toContain("anna@example.test");
    expect(h).toContain(m === itMsgs ? "Italiano" : "English");
  });

  it("shows approval requests and only offers renaming for an active owner", async () => {
    request.current = { needsApproval: true };
    const owner = { role: "customer_owner", organizationStatus: "active", organizationId: "org_1", organizationName: "Active Co" };
    me.current = {
      user: { totpEnabled: true },
      memberships: [
        owner,
        { ...owner, organizationId: "org_2", organizationName: "Not selected" },
        { ...owner, role: "customer_collaborator", organizationName: "Other owner" },
        { ...owner, organizationId: "org_platform_ops", organizationName: "Internal Co" },
        { ...owner, organizationStatus: "suspended", organizationName: "Inactive Co" },
      ],
    };
    const h = await page(m);
    expect(h).toContain(m.account.details.approval);
    expect(h).toContain(m.account.details.review);
    expect(h).toContain(`${m.account.requests.request} · Active Co`);
    expect(h).toContain("Active Co");
    expect(h).not.toContain("Other owner");
    expect(h).not.toContain("Not selected");
    expect(h).not.toContain("Internal Co");
    expect(h).not.toContain("Inactive Co");
  });

  it("only sends personal requests and changes in the selected company to the customer", async () => {
    const item = { id: "one", status: "approved", field: "organization", createdAt: "2026-01-01T10:00:00Z" };
    requests.current = [
      { ...item, organizationId: "org_1", organizationName: "Selected" },
      { ...item, id: "two", organizationId: "org_2", organizationName: "Other company" },
      { ...item, id: "three", field: "name", status: "pending", organizationId: null },
    ];
    const h = await page(m);
    expect(h).toContain("Selected");
    expect(h).not.toContain("Other company");
    expect(h).toContain(m.account.requests.status.pending);
    expect(h).toContain(m.account.details.review);
  });

  it("keeps direct administrator settings out of the customer request flow", async () => {
    session.user.isServerAdmin = true;
    try {
      const h = await page(m);
      expect(h).not.toContain(m.account.requests.mine);
      expect(h).toContain(m.account.details.edit);
      expect(h).toContain(m.account.details.change);
    } finally {
      session.user.isServerAdmin = false;
    }
  });

  it("shows an alert when the two-step state cannot be read", async () => {
    me.current = null;
    const h = await page(m);
    expect(h).toContain(`role="alert"`);
    expect(h).toContain(m.account.loadError);
    expect(h).toContain(m.account.catalog.totpUnavailable);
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
