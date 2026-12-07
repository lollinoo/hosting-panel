import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

// What the radio group was given: the real dropdown renders only its trigger on the server.
const group = vi.hoisted(() => ({ onValueChange: undefined as ((value: string) => void) | undefined }));
// The props the content was given: where the menu opens.
const content = vi.hoisted(() => ({ props: undefined as Record<string, unknown> | undefined }));

vi.mock("@/components/ui/dropdown-menu", async () => {
  const { createElement: h, Fragment: F } = await import("react");
  const pass = ({ children }: { children?: ReactNode }) => h(F, null, children);
  return {
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: ({ children, ...props }: { children?: ReactNode }) => {
      content.props = props;
      return h(F, null, children);
    },
    DropdownMenuRadioGroup: ({
      children,
      value,
      onValueChange,
    }: {
      children?: ReactNode;
      value: string;
      onValueChange: (value: string) => void;
    }) => {
      group.onValueChange = onValueChange;
      return h("div", { "data-value": value }, children);
    },
    DropdownMenuRadioItem: ({ children, value }: { children?: ReactNode; value: string }) =>
      h("span", { "data-item": value }, children),
  };
});

import { getMessages, type Locale } from "@/i18n";
import { I18nProvider } from "@/i18n/provider";
import { ThemeProvider } from "@/theme/provider";
import { themeCookie } from "@/theme/theme";
import { ThemeMenu } from "@/components/shared/theme-menu";

const html = (node: ReactNode, locale: Locale = "en") =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, messages: getMessages(locale), children: node }));

afterEach(() => {
  group.onValueChange = undefined;
  content.props = undefined;
  vi.unstubAllGlobals();
});

it.each([
  ["en", ["System", "Light", "Dark"]],
  ["it", ["Sistema", "Chiaro", "Scuro"]],
] as const)("offers system, light and dark in %s", (locale, [system, light, dark]) => {
  expect(html(createElement(ThemeMenu), locale)).toContain(
    `<span data-item="system">${system}</span><span data-item="light">${light}</span><span data-item="dark">${dark}</span>`,
  );
});

it.each(["system", "light", "dark"] as const)("checks %s when the provider says so", (theme) => {
  expect(html(createElement(ThemeProvider, { theme, children: createElement(ThemeMenu) }))).toContain(`<div data-value="${theme}">`);
});

it.each([
  ["dark", "dark"],
  ["bogus", "system"],
  ["", "system"],
] as const)("turns the picked value %j into the choice %s", (picked, choice) => {
  const doc = { cookie: "", documentElement: { dataset: {} as DOMStringMap } };
  vi.stubGlobal("document", doc);
  html(createElement(ThemeMenu));
  group.onValueChange?.(picked);
  expect(doc.cookie).toBe(themeCookie(choice));
  expect(doc.documentElement.dataset.theme).toBe(choice);
});

it("opens where Radix puts it, ending at the button's right edge, when no side is asked for", () => {
  html(createElement(ThemeMenu));
  expect(content.props?.align).toBe("end");
  expect(content.props).not.toHaveProperty("side", "top");
  expect(content.props?.side).toBeUndefined();
});

it("opens upwards, still ending at the button's right edge, when it is asked to (the sidebar footer, at the bottom of the window)", () => {
  html(createElement(ThemeMenu, { side: "top" }));
  expect(content.props?.side).toBe("top");
  expect(content.props?.align).toBe("end");
});
