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

it("names its trigger in both languages", () => {
  expect(html(createElement(ThemeMenu), "en")).toContain('aria-label="Theme"');
  expect(html(createElement(ThemeMenu), "it")).toContain('aria-label="Tema"');
});

it("sits in the admin header and in the customer top bar", () => {
  expect(html(createElement(Header, { userName: "Someone", email: "someone@example.com", csrfToken: "csrf" }))).toContain('aria-label="Theme"');
  expect(html(createElement(CustomerTopBar, { apps: [], userName: "Someone", csrfToken: "csrf" }))).toContain('aria-label="Theme"');
});
