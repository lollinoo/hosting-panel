// The pages a person sees before they reach the panel show the panel's mark and name above the card, and their tab reads
// "<page> - <name>" (the page writes both halves). Only the session, the locale, the API hop and the router are replaced.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrandingProvider } from "@/branding/provider";
import { en } from "@/i18n/en";
import { it as itMsgs } from "@/i18n/it";
import { I18nProvider } from "@/i18n/provider";

const locale = vi.hoisted(() => ({ current: "en" as "en" | "it" }));
const session = vi.hoisted(() => ({ current: null as unknown }));
const fetchUpstream = vi.hoisted(() => vi.fn());
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => locale.current }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "panel.test" }) }));
vi.mock("@/lib/server-session", () => ({ getServerSession: async () => session.current }));
vi.mock("@/lib/server-api", () => ({ fetchServerMe: async () => null }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

import ChangePasswordPage, { generateMetadata as changePasswordTitle } from "@/app/account/change-password/page";
import ForgotPasswordPage, { generateMetadata as forgotTitle } from "@/app/forgot-password/page";
import LoginPage, { generateMetadata as loginTitle } from "@/app/login/page";
import ResetPasswordPage, { generateMetadata as resetTitle } from "@/app/reset-password/page";
import { AuthFrame } from "@/components/auth/auth-frame";
import { brandMark } from "@/lib/initials";

const STORED = { name: "Studio Rossi", accent: "teal" } as const;
const DEFAULTS = { name: "Hosting Panel", accent: "blue" } as const;

const inFrame = (child: ReactElement, branding: { name: string; accent: string } = STORED, m = en) =>
  renderToStaticMarkup(
    createElement(I18nProvider, {
      locale: m === en ? "en" : "it",
      messages: m,
      children: createElement(BrandingProvider, { branding: branding as never, children: child }),
    }),
  );

const panelIsCalled = (name: string) => fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name, accent: "teal" } } });

beforeEach(() => {
  locale.current = "en";
  session.current = null;
  fetchUpstream.mockReset();
  panelIsCalled(STORED.name);
});

describe("the sign-in frame", () => {
  it("shows the mark, hidden from assistive technology, and the name beside it, above the card", () => {
    const h = inFrame(createElement(AuthFrame, null, createElement("section", { id: "card" }, "card")));
    expect(h).toContain(`<span aria-hidden="true"`);
    expect(h).toContain(`>${brandMark("Studio Rossi")}</span>`);
    expect(h).toContain(">Studio Rossi</p>");
    expect(h.indexOf(">Studio Rossi</p>")).toBeLessThan(h.indexOf('id="card"'));
  });

  it("draws the mark as the sidebar block does", () => {
    const h = inFrame(createElement(AuthFrame, null));
    const classes = /<span aria-hidden="true" class="([^"]*)"/.exec(h)![1]!.split(/\s+/);
    for (const c of ["size-8", "rounded-md", "bg-accent", "text-on-accent", "text-label", "font-semibold"]) expect(classes).toContain(c);
  });

  it("keeps the whole name for a long one that is cut, and escapes it", () => {
    const h = inFrame(createElement(AuthFrame, null), { name: 'A <b>"x"</b> & co', accent: "blue" });
    expect(h).not.toContain("<b>");
    expect(h).toContain('title="A &lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; co"');
    expect(h).toContain("truncate");
  });

  it("falls back to the default name and mark without a provider", () => {
    const h = renderToStaticMarkup(createElement(I18nProvider, { locale: "en", messages: en, children: createElement(AuthFrame, null) }));
    expect(h).toContain(">HP</span>");
    expect(h).toContain(">Hosting Panel</p>");
  });

  it("renders uploaded light/dark logos, hides name when hideNameWithLogo is enabled, and shows loginTagline and footer links", () => {
    const rich = {
      name: "Studio Rossi",
      accent: "teal" as const,
      hideNameWithLogo: true,
      assets: {
        logoLight: { slot: "logo_light" as const, mimeType: "image/png" as const, sha256: "a".repeat(64), byteSize: 100, width: 200, height: 50, updatedAt: "2026-12-19T12:00:00.000Z" },
        logoDark: { slot: "logo_dark" as const, mimeType: "image/png" as const, sha256: "b".repeat(64), byteSize: 100, width: 200, height: 50, updatedAt: "2026-12-19T12:00:00.000Z" },
        favicon: null,
      },
      loginTagline: { it: "Portale gestito", en: "Managed portal" },
      footerText: { it: "© Studio Rossi", en: null },
      links: {
        supportEmail: "help@rossi.test",
        supportUrl: "https://support.rossi.test",
        websiteUrl: "https://rossi.test",
        privacyUrl: "https://rossi.test/privacy",
        termsUrl: null,
      },
    };
    const h = inFrame(createElement(AuthFrame, null, createElement("section", null, "card")), rich, en);
    expect(h).toContain("/api/branding/assets/logo_light?v=aaaaaaaaaaaaaaaa");
    expect(h).toContain("/api/branding/assets/logo_dark?v=bbbbbbbbbbbbbbbb");
    expect(h).toContain("hp-logo-light");
    expect(h).toContain("hp-logo-dark");
    expect(h).toContain('<span class="sr-only">Studio Rossi</span>');
    expect(h).toContain("Managed portal");
    expect(h).toContain("https://support.rossi.test");
    expect(h).toContain("mailto:help@rossi.test");
    expect(h).toContain("© Studio Rossi");
  });
});

describe.each([
  ["login", () => LoginPage(), loginTitle, en.login.title, itMsgs.login.title],
  ["forgot-password", () => ForgotPasswordPage(), forgotTitle, en.login.forgot.title, itMsgs.login.forgot.title],
  ["reset-password", () => ResetPasswordPage(), resetTitle, en.login.reset.title, itMsgs.login.reset.title],
  ["account/change-password", async () => ChangePasswordPage(), changePasswordTitle, en.account.changePasswordTitle, itMsgs.account.changePasswordTitle],
] as const)("the %s page", (_name, page, title, enTitle, itTitle) => {
  beforeEach(() => {
    session.current = { accessToken: "t", csrfToken: "c", user: {} };
  });

  it("titles the tab with its own heading and the panel's name, in the language in force", async () => {
    expect(await title()).toEqual({ title: { absolute: `${enTitle} - Studio Rossi` } });
    locale.current = "it";
    expect(await title()).toEqual({ title: { absolute: `${itTitle} - Studio Rossi` } });
  });

  it("titles the tab with the default name when the API cannot be read", async () => {
    fetchUpstream.mockRejectedValue(new Error("the API is down"));
    expect(await title()).toEqual({ title: { absolute: `${enTitle} - Hosting Panel` } });
  });

  // Next fills every %s of a title template, so the name is joined here and handed over whole.
  it("writes a %s in the name as it is", async () => {
    panelIsCalled("Studio %s");
    expect(await title()).toEqual({ title: { absolute: `${enTitle} - Studio %s` } });
  });

  it("shows the stored name and mark above the card", async () => {
    // The login page sends a person with a session home: it is shown to one without.
    if (_name === "login") session.current = null;
    const h = inFrame(await page());
    expect(h).toContain(">Studio Rossi</p>");
    expect(h).toContain(`>${brandMark("Studio Rossi")}</span>`);
    expect(h.indexOf(">Studio Rossi</p>")).toBeLessThan(h.indexOf(enTitle));
  });

  it("shows the default name when nothing is stored", async () => {
    if (_name === "login") session.current = null;
    const h = inFrame(await page(), DEFAULTS);
    expect(h).toContain(">Hosting Panel</p>");
  });
});
