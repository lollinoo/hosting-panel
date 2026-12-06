import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/apps",
  useParams: () => ({}),
}));

import { getMessages, type Locale } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { ThemeProvider } from "@/theme/provider";
import { ThemeMenu } from "@/components/shared/theme-menu";
import { Header } from "@/components/layout/header";
import { CustomerTopBar } from "@/components/customer/top-bar";

// The real dropdown renders only its trigger on the server.
const html = (node: ReactNode, locale: Locale = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: getMessages(locale), children: node }));

it.each([
  ["system", "lucide-monitor"],
  ["light", "lucide-sun"],
  ["dark", "lucide-moon"],
] as const)("shows the %s theme on its trigger", (theme, icon) => {
  expect(html(createElement(ThemeProvider, { theme, children: createElement(ThemeMenu) }))).toContain(icon);
});

it.each([
  ["en", "system", "Theme: System"],
  ["en", "light", "Theme: Light"],
  ["en", "dark", "Theme: Dark"],
  ["it", "system", "Tema: Sistema"],
  ["it", "light", "Tema: Chiaro"],
  ["it", "dark", "Tema: Scuro"],
] as const)("names the %s trigger after the %s choice: %s", (locale, theme, label) => {
  const out = html(createElement(ThemeProvider, { theme, children: createElement(ThemeMenu) }), locale);
  expect(out).toContain(`aria-label="${label}"`);
  expect(out).toContain(`title="${label}"`);
});

it("hides its icon from a screen reader, since the trigger is named", () => {
  expect(html(createElement(ThemeMenu))).toMatch(/<svg[^>]*aria-hidden="true"/);
});

it("is as tall as the account button beside it", () => {
  const out = html(createElement(ThemeMenu, { className: "ml-2" }));
  expect(out).toContain("h-8 w-8");
  expect(out).not.toContain("h-9");
  expect(out).toContain("ml-2");
});

it("sits in the admin header and in the customer top bar", () => {
  expect(html(createElement(Header, { userName: "Someone", email: "someone@example.com", csrfToken: "csrf" }))).toContain('aria-label="Theme: System"');
  expect(html(createElement(CustomerTopBar, { apps: [], userName: "Someone", csrfToken: "csrf" }))).toContain('aria-label="Theme: System"');
});
