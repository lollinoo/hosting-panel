import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { DEFAULT_BRANDING } from "@hosting-panel/contracts";
import RootLayout, { generateMetadata } from "@/app/layout";
import { useBranding } from "@/branding/provider";

// The server writes the theme and the accent on <html> itself, so the first paint is right with no script. Only the cookie,
// the locale, the fonts and the API hop are replaced; the layout, the theme code and the branding read run for real. The font class names do not
// start with font-: cn() (tailwind-merge) keeps only the last of several font-* classes.
const jar = vi.hoisted(() => ({ value: undefined as string | undefined }));
const fetchUpstream = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "panel.test" }),
  cookies: async () => ({
    get: (name: string) => (name === "hp_theme" && jar.value !== undefined ? { value: jar.value } : undefined),
  }),
}));
vi.mock("@/lib/upstream", () => ({ fetchUpstream: (...a: unknown[]) => fetchUpstream(...a) }));
vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/app/fonts", () => ({
  sans: { variable: "variable-sans" },
  mono: { variable: "variable-mono" },
}));

const render = async (children: React.ReactNode = null) => renderToStaticMarkup(await RootLayout({ children }));
const stored = (name: string, accent: string) => fetchUpstream.mockResolvedValue({ ok: true, status: 200, data: { data: { name, accent } } });
const NamePlate = () => createElement("p", { id: "plate" }, useBranding().name);

beforeEach(() => {
  jar.value = undefined;
  fetchUpstream.mockReset();
  fetchUpstream.mockRejectedValue(new Error("the API is down"));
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

describe("the accent and the name", () => {
  it.each(["blue", "teal", "violet", "rose"])("renders the stored accent %s on <html>, next to the theme", async (accent) => {
    stored("Studio Rossi", accent);
    jar.value = "light";
    const html = await render();
    expect(html).toMatch(/<html[^>]*data-theme="light"/);
    expect(html).toMatch(new RegExp(`<html[^>]*data-accent="${accent}"`));
  });

  it("falls back to blue when the API cannot be read", async () => {
    expect(await render()).toMatch(/<html[^>]*data-accent="blue"/);
  });

  it.each([
    ["an error status", { ok: false, status: 500, error: {} }],
    ["an accent that is not one of the four", { ok: true, status: 200, data: { data: { name: "X", accent: '"><b>x</b>' } } }],
  ])("falls back to blue on %s, and never writes the value", async (_l, reply) => {
    fetchUpstream.mockResolvedValue(reply);
    const html = await render();
    expect(html).toMatch(/<html[^>]*data-accent="blue"/);
    expect(html).not.toContain("<b>x</b>");
  });

  it("hands the stored name to the components below it", async () => {
    stored("Studio Rossi", "teal");
    expect(await render(createElement(NamePlate))).toContain('<p id="plate">Studio Rossi</p>');
  });

  it("hands the default name to them when the API cannot be read", async () => {
    expect(await render(createElement(NamePlate))).toContain('<p id="plate">Hosting Panel</p>');
  });

  it("titles the tab with the plain name, with no template for a page to fill", async () => {
    stored("Studio Rossi", "teal");
    const meta = await generateMetadata();
    expect(meta.title).toBe("Studio Rossi");
  });

  it("titles the tab Hosting Panel when the API cannot be read", async () => {
    const meta = await generateMetadata();
    expect(meta.title).toBe(DEFAULT_BRANDING.name);
  });

  // Next fills every %s of a title template with the page's title, so a name that held one must not be a template.
  it("leaves a %s in the name as it is", async () => {
    stored("Studio %s", "teal");
    expect((await generateMetadata()).title).toBe("Studio %s");
  });

  it("keeps the description when unset and uses custom metaDescription and favicon when set", async () => {
    expect((await generateMetadata()).description).toBe("Gestisci i tuoi siti e il tuo hosting in un unico posto.");

    fetchUpstream.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        data: {
          name: "Studio Rossi",
          accent: "teal",
          metaDescription: { it: "Descrizione IT", en: "Custom EN description" },
          assets: {
            logoLight: null,
            logoDark: null,
            favicon: {
              slot: "favicon",
              mimeType: "image/png",
              sha256: "f".repeat(64),
              byteSize: 256,
              width: 64,
              height: 64,
              updatedAt: "2026-12-19T12:00:00.000Z",
            },
          },
        },
      },
    });
    const meta = await generateMetadata();
    expect(meta.description).toBe("Custom EN description");
    expect(meta.icons).toEqual({
      icon: [{ url: `/api/branding/assets/favicon?v=${"f".repeat(16)}`, type: "image/png" }],
    });
  });
});
