// The three not-found pages (DESIGN.md, "Empty and error: the shared block"): the shared error block on the surface, one
// outline back button with the back arrow, no all-caps eyebrow, no bold title and no hand-made card.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/i18n/en";

vi.mock("@/i18n/server", () => ({ getRequestLocale: async () => "en" }));

import RootNotFound from "@/app/not-found";
import SitesNotFound from "@/app/(customer)/sites/not-found";
import AppsNotFound from "@/app/(customer)/apps/not-found";

const FILES = ["src/app/not-found.tsx", "src/app/(customer)/sites/not-found.tsx", "src/app/(customer)/apps/not-found.tsx"];
const html = async (page: () => Promise<unknown>) => renderToStaticMarkup((await page()) as never).replaceAll("&#x27;", "'");

describe("the not-found pages", () => {
  it.each(FILES)("%s has no eyebrow, bold title, card or legacy token", (f) => {
    const src = readFileSync(join(__dirname, "..", f), "utf8");
    for (const bad of ["uppercase", "font-bold", "shadow-sm", "text-primary", "bg-card", "text-card-foreground", "text-muted-foreground"]) {
      expect(src).not.toContain(bad);
    }
  });

  it.each([
    ["root", RootNotFound, "/", en.notFound.title, en.notFound.back],
    ["sites", SitesNotFound, "/apps", en.notFound.title, en.notFound.back],
    ["apps", AppsNotFound, "/apps", en.apps.notFound.title, en.apps.notFound.back],
  ] as const)("the %s page draws the shared error block with one way back", async (_n, page, href, title, back) => {
    const h = await html(page);
    expect(h).toContain("rounded-lg border bg-surface");
    expect(h).toContain('role="alert"');
    expect(h).toContain(title);
    expect(h).toContain("text-section font-semibold");
    expect(h.match(/<h1/g)).toHaveLength(1);
    expect(h).toMatch(new RegExp(`<h1 class="text-section font-semibold text-foreground">${title}</h1>`));
    for (const bad of ["uppercase", "font-bold", "shadow-sm", "rounded-xl"]) expect(h).not.toContain(bad);
    expect([...h.matchAll(/<a[^>]*href="([^"]*)"/g)].map((m) => m[1])).toEqual([href]);
    expect(h).toMatch(/<a [^>]*><svg[^>]*aria-hidden="true"/);
    expect(h).toContain(back);
  });

  it("the customer pages render inside the frame, so they draw no main of their own", async () => {
    expect(await html(SitesNotFound)).not.toContain("<main");
    expect(await html(AppsNotFound)).not.toContain("<main");
  });

  it("the root page fills the screen", async () => {
    expect(await html(RootNotFound)).toContain("min-h-screen");
  });
});
