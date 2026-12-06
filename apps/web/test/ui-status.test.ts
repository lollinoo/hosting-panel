// The status components of the redesign (DESIGN.md, "Components"): one pill, a dot plus the word in one of five tones; a badge
// that renders that pill for a status and is a neutral label otherwise; and the customer site pill, which speaks in the tones.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITE_STATUSES } from "@hosting-panel/contracts";
import { Badge, BADGE_TONE, type BadgeVariant } from "@/components/ui/badge";
import { StatusPill, TONES, type Tone } from "@/components/ui/status-pill";
import { toSiteStatusView } from "@/components/customer/status-pill";

const SHADOW = /(?<![\w-])shadow(?:-[\w]+)?(?![\w-])/;

const UI_DIR = path.resolve(__dirname, "../src/components/ui");

/** A class attribute as React writes it into markup: `&`, `<`, `>` and quotes arrive as entities, so read them back. */
const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** The classes of the first `<tag>` in the markup, as a list, so `toContain` matches whole classes and not pieces of one. */
function classesOf(markup: string, tag: string): string[] {
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*?\\sclass="([^"]*)"`).exec(markup);
  expect(match, `${tag} in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

const pill = (tone: Tone, props: object = {}) => renderToStaticMarkup(createElement(StatusPill, { tone, ...props }, "Word"));
const badge = (variant: BadgeVariant | undefined, props: object = {}) =>
  renderToStaticMarkup(createElement(Badge, { variant, ...props }, "Word"));

describe("a pill is a dot plus the word", () => {
  it.each(TONES)("%s is a fully rounded span on its own ground, in its own colour, at the label size", (tone) => {
    const markup = pill(tone);
    const list = classesOf(markup, "span");
    for (const token of ["rounded-full", `bg-${tone}-bg`, `text-${tone}`, "text-label", "font-medium"]) {
      expect(list, token).toContain(token);
    }
    expect(markup).toContain(`data-tone="${tone}"`);
  });

  it.each(TONES)("%s has an aria-hidden dot span first, and the word after it", (tone) => {
    const markup = pill(tone);
    expect(markup).toMatch(/^<span [^>]*>\s*<span [^>]*aria-hidden="true"[^>]*><\/span>Word<\/span>$/);
  });

  it("keeps its weight when a caller passes a size", () => {
    const list = classesOf(pill("ok", { className: "text-xs" }), "span");
    expect(list).toContain("font-medium");
    expect(list).toContain("text-xs");
    expect(list).not.toContain("text-label");
  });

  it("merges a caller's class last", () => {
    const list = classesOf(pill("ok", { className: "px-4" }), "span");
    expect(list).toContain("px-4");
    expect(list).not.toContain("px-2");
  });
});

describe("the busy dot is a ring", () => {
  const dot = (tone: Tone) => classesOf(pill(tone).replace(/^<span[^>]*>/, ""), "span");

  it("is a bordered circle with no fill", () => {
    const list = dot("busy");
    expect(list).toContain("border-busy");
    expect(list).toContain("rounded-full");
    expect(list).not.toContain("bg-busy");
  });

  it.each(TONES.filter((tone) => tone !== "busy"))("%s is a filled circle", (tone) => {
    const list = dot(tone);
    expect(list).toContain(`bg-${tone}`);
    expect(list).toContain("rounded-full");
    expect(list.some((c) => c.startsWith("border"))).toBe(false);
  });
});

describe("Badge renders the pill for a status", () => {
  const STATUS: [BadgeVariant, Tone][] = [
    ["ok", "ok"],
    ["success", "ok"],
    ["warning", "warn"],
    ["destructive", "down"],
    ["busy", "busy"],
  ];

  it.each(STATUS)("%s renders the same markup as the %s pill", (variant, tone) => {
    expect(badge(variant)).toBe(pill(tone));
  });

  it("maps each tone to itself and the legacy names onto the tones", () => {
    for (const tone of TONES) expect(BADGE_TONE[tone]).toBe(tone);
    expect(BADGE_TONE.success).toBe("ok");
    expect(BADGE_TONE.warning).toBe("warn");
    expect(BADGE_TONE.destructive).toBe("down");
    expect(BADGE_TONE.secondary).toBeUndefined();
    expect(BADGE_TONE.outline).toBeUndefined();
    expect(BADGE_TONE.default).toBeUndefined();
  });

  it("passes its props on to the pill", () => {
    expect(badge("ok", { title: "T", className: "px-4" })).toBe(pill("ok", { title: "T", className: "px-4" }));
  });
});

describe("Badge renders a neutral label otherwise", () => {
  it.each<[string, BadgeVariant | undefined]>([
    ["secondary", "secondary"],
    ["outline", "outline"],
    ["default", "default"],
    ["no variant", undefined],
  ])("%s is a bordered label in the muted colour, with no dot and no ground", (_name, variant) => {
    const markup = badge(variant);
    const list = classesOf(markup, "span");
    for (const token of ["border", "border-border", "rounded-md", "text-label", "font-medium", "text-muted-2"]) {
      expect(list, token).toContain(token);
    }
    expect(markup).not.toContain("aria-hidden");
    expect(markup).not.toContain("data-tone");
    expect(list.some((c) => c.endsWith("-bg"))).toBe(false);
    expect(list.some((c) => SHADOW.test(c))).toBe(false);
  });

  it("merges a caller's class last", () => {
    const list = classesOf(badge("outline", { className: "px-4" }), "span");
    expect(list).toContain("px-4");
    expect(list).not.toContain("px-1.5");
  });
});

describe("only menus and dialogs carry a shadow", () => {
  const FLOATING = ["dialog.tsx", "dropdown-menu.tsx", "select.tsx"];

  it("keeps every other ui component flat", () => {
    const files = fs.readdirSync(UI_DIR).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(0);
    const withShadow = files.filter((f) => SHADOW.test(fs.readFileSync(path.join(UI_DIR, f), "utf-8")));
    for (const f of withShadow) expect(FLOATING, `${f} carries a shadow`).toContain(f);
  });
});

describe("the customer site pill speaks in tones", () => {
  it.each<[string, (typeof SITE_STATUSES)[number], Tone, boolean]>([
    ["a ready site is ok", "ready", "ok", false],
    ["a ready site with a drift summary is warn", "ready", "warn", true],
    ["a deploying site is busy", "deploying", "busy", false],
    ["a stopped site is idle", "stopped", "idle", false],
    ["a degraded site is down", "degraded", "down", false],
    ["a site in maintenance is warn", "maintenance", "warn", false],
  ])("%s", (_name, status, tone, drifted) => {
    const drift = {
      totalServices: 1,
      inSyncCount: 0,
      driftedCount: 1,
      unknownCount: 0,
      overallDriftStatus: "drifted" as const,
    };
    expect(toSiteStatusView(status, drifted ? drift : undefined).tone).toBe(tone);
  });

  it("returns a tone of the pill for every status", () => {
    for (const status of SITE_STATUSES) expect(TONES, status).toContain(toSiteStatusView(status).tone);
  });
});
