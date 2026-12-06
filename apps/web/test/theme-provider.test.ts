import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ThemeProvider, useTheme } from "@/theme/provider";
import { themeCookie } from "@/theme/theme";

// The repo has no DOM renderer, so this reads what the first render gives. A re-render with a new `theme` prop
// (another tab changed the theme, then this page refreshed) cannot be shown statically and has no test here.
function Probe() {
  return createElement("span", null, useTheme().theme);
}

afterEach(() => vi.unstubAllGlobals());

it.each(["light", "dark"] as const)("gives the server's %s choice to its children", (theme) => {
  expect(renderToStaticMarkup(createElement(ThemeProvider, { theme, children: createElement(Probe) }))).toBe(
    `<span>${theme}</span>`,
  );
});

it("says system without a provider", () => {
  expect(renderToStaticMarkup(createElement(Probe))).toBe("<span>system</span>");
});

it("still writes the cookie and the attribute without a provider", () => {
  const doc = { cookie: "", documentElement: { dataset: {} as DOMStringMap } };
  vi.stubGlobal("document", doc);
  let seen: ReturnType<typeof useTheme> | undefined;
  renderToStaticMarkup(
    createElement(function Capture() {
      seen = useTheme();
      return null;
    }),
  );
  seen?.setTheme("light");
  expect(doc.cookie).toBe(themeCookie("light"));
  expect(doc.documentElement.dataset.theme).toBe("light");
});
