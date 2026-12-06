import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import RootLayout from "@/app/layout";

// The server writes the theme on <html> itself, so the first paint is right with no script. Only the cookie,
// the locale and the fonts are replaced; the layout and the theme code run for real. The font class names do not
// start with font-: cn() (tailwind-merge) keeps only the last of several font-* classes.
const jar = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "hp_theme" && jar.value !== undefined ? { value: jar.value } : undefined),
  }),
}));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/app/fonts", () => ({
  sans: { variable: "variable-sans" },
  mono: { variable: "variable-mono" },
}));

const render = async () => renderToStaticMarkup(await RootLayout({ children: null }));

beforeEach(() => {
  jar.value = undefined;
});

it("renders the chosen theme on <html>", async () => {
  jar.value = "dark";
  expect(await render()).toMatch(/<html[^>]*data-theme="dark"/);
});

it.each([undefined, "bogus", '"><b>x</b>'])("renders system for a cookie of %j, and never its value", async (v) => {
  jar.value = v;
  const html = await render();
  expect(html).toMatch(/<html[^>]*data-theme="system"/);
  if (v) expect(html).not.toContain(v);
});

it("puts both font variables on <html>", async () => {
  expect(await render()).toMatch(/<html[^>]*class="[^"]*variable-sans[^"]*variable-mono/);
});
