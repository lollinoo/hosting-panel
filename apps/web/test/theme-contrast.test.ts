import { describe, expect, it } from "vitest";
import { composite, contrastRatio, mix, parseColour, toHex, type Rgb } from "@/theme/contrast";
import { ACCENT_KEYS, ACCENT_SOFT_PERCENT, accents, dark, light, terminal, TOKEN_NAMES, type Palette } from "@/theme/tokens";

type Colour = string | Rgb;
type Pair = [name: string, fg: Colour, bg: Colour, min: number];
type Theme = "light" | "dark";

const TEXT_TOKENS = ["text", "text-2", "muted", "muted-2"] as const;
const TEXT_GROUNDS = ["bg", "chrome", "surface", "surface-2", "hover"] as const;
const TONES = ["ok", "warn", "down", "idle", "busy"] as const;
const PAGE_GROUNDS = ["surface", "bg"] as const;

/** The pairs a theme must keep: text at 4.5:1 (WCAG 1.4.3), control edges and the focus ring at 3:1 (WCAG 1.4.11). */
function pairsFor(theme: Theme, p: Palette): Pair[] {
  const pairs: Pair[] = [];
  for (const t of TEXT_TOKENS) {
    for (const g of TEXT_GROUNDS) pairs.push([`${theme}: ${t} on ${g}`, p[t], p[g], 4.5]);
  }
  for (const g of ["chrome", "surface"] as const) pairs.push([`${theme}: faint on ${g}`, p.faint, p[g], 4.5]);
  for (const tone of TONES) {
    for (const g of PAGE_GROUNDS) {
      pairs.push([`${theme}: ${tone} on ${tone}-bg over ${g}`, p[tone], composite(p[`${tone}-bg`], p[g]), 4.5]);
      pairs.push([`${theme}: ${tone} on ${g}`, p[tone], p[g], 4.5]);
    }
  }
  // An error line in the sidebar (the footer's refused language change) is `down` on `chrome`, which is not a page ground.
  pairs.push([`${theme}: down on chrome`, p.down, p.chrome, 4.5]);
  pairs.push([`${theme}: on-down on down`, p["on-down"], p.down, 4.5]);
  // The support banner's refusal is `down` (`text-destructive`) on the banner's ground, `warn-bg`, laid over the page ground the
  // notice row sits on.
  pairs.push([`${theme}: down on warn-bg over bg (the support banner's error line)`, p.down, composite(p["warn-bg"], p.bg), 4.5]);
  // The filled destructive button darkens on hover to `down` at 90% over the ground it sits on, and its word stays `on-down`.
  for (const g of PAGE_GROUNDS) pairs.push([`${theme}: on-down on down/90 over ${g}`, p["on-down"], mix(p.down, 90, p[g]), 4.5]);
  // The bar of a progress track is `busy` on `idle-bg`: a graphic, so 3:1 (WCAG 1.4.11), over each ground the track sits on.
  for (const g of PAGE_GROUNDS) pairs.push([`${theme}: busy bar on idle-bg track over ${g}`, p.busy, composite(p["idle-bg"], p[g]), 3]);
  // The fill of a meter is `muted-2`, `warn` or `down` on that same track: also a graphic, so 3:1.
  for (const fill of ["muted-2", "warn", "down"] as const) {
    for (const g of PAGE_GROUNDS) pairs.push([`${theme}: meter ${fill} fill on idle-bg track over ${g}`, p[fill], composite(p["idle-bg"], p[g]), 3]);
  }
  for (const g of PAGE_GROUNDS) pairs.push([`${theme}: control-border on ${g}`, p["control-border"], p[g], 3]);
  // The search triggers (the administrator's in the sidebar, the customer's in the top bar) have their edge on `chrome`.
  pairs.push([`${theme}: control-border on chrome`, p["control-border"], p.chrome, 3]);
  for (const key of ACCENT_KEYS) {
    const { accent, onAccent } = accents[key][theme];
    // The hex that tokens.css declares, rounded as the generator rounds it, not the unrounded blend.
    const soft = toHex(mix(accent, ACCENT_SOFT_PERCENT[theme], p.surface));
    pairs.push([`${theme}: ${key} on-accent on ${key}`, onAccent, accent, 4.5]);
    // The filled button darkens on hover to the accent at 90% over the ground it sits on, and its word stays `on-accent`.
    for (const g of PAGE_GROUNDS) pairs.push([`${theme}: ${key} on-accent on ${key}/90 over ${g}`, onAccent, mix(accent, 90, p[g]), 4.5]);
    for (const g of ["surface", "bg", "chrome"] as const) pairs.push([`${theme}: ${key} on ${g}`, accent, p[g], 4.5]);
    // The focus ring is the accent; on surface, bg and chrome it is held to 4.5:1 above.
    for (const g of ["surface-2", "hover"] as const) pairs.push([`${theme}: ${key} focus ring on ${g}`, accent, p[g], 3]);
    pairs.push([`${theme}: ${key} on ${key}-soft`, accent, soft, 4.5]);
    pairs.push([`${theme}: text on ${key}-soft`, p.text, soft, 4.5]);
    // A selected table row is filled with accent-soft, and a cell in it may hold muted text.
    pairs.push([`${theme}: muted on ${key}-soft`, p.muted, soft, 4.5]);
  }
  return pairs;
}

describe("the contrast helpers", () => {
  it("know the reference values", () => {
    expect(contrastRatio("#FFFFFF", "#000000")).toBeCloseTo(21, 5);
    expect(contrastRatio("#767676", "#FFFFFF")).toBeCloseTo(4.54, 2);
    expect(composite("rgba(0, 0, 0, 0.5)", "#FFFFFF")).toEqual([127.5, 127.5, 127.5]);
    expect(mix("#000000", 10, "#FFFFFF")).toEqual([229.5, 229.5, 229.5]);
  });
  it("write a blended colour as #RRGGBB: each channel rounded, clamped to 0..255, in capitals", () => {
    expect(toHex([229.5, 229.5, 229.5])).toBe("#E6E6E6");
    expect(toHex([0, 0, 0])).toBe("#000000");
    expect(toHex([255, 255, 255])).toBe("#FFFFFF");
    expect(toHex([-3, 255.4, 300])).toBe("#00FFFF");
    expect(parseColour(toHex(mix("#1F4FD8", 10, "#FFFFFF"))).rgb).toEqual([233, 237, 251]);
  });
  it("refuse a colour they cannot read", () => {
    expect(() => contrastRatio("oklch(0.5 0 0)", "#FFFFFF")).toThrow();
    expect(() => parseColour("rgba(256, 0, 0, 1)")).toThrow(/Cannot read the colour/);
  });
  it("refuse a translucent colour where only an opaque one has a contrast", () => {
    expect(() => contrastRatio(dark["ok-bg"], dark.surface)).toThrow(/translucent/);
    expect(() => composite("#000000", "rgba(0, 0, 0, 0.5)")).toThrow(/translucent/);
  });
});

describe("the tokens", () => {
  it.each([
    ["light", light],
    ["dark", dark],
  ] as const)("%s: every token is a colour the helpers can read", (_theme, palette) => {
    expect(Object.keys(palette)).toEqual([...TOKEN_NAMES]);
    for (const name of TOKEN_NAMES) expect(() => parseColour(palette[name]), name).not.toThrow();
  });
});

describe.each([
  ["light", light],
  ["dark", dark],
] as const)("the %s theme meets WCAG AA", (theme, palette) => {
  it.each(pairsFor(theme, palette))("%s", (_name, fg, bg, min) => {
    expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(min);
  });
});

// The terminal has one palette in both themes (DESIGN.md "The terminal palette"), so it is tested once, not per theme.
describe("the terminal palette meets WCAG AA", () => {
  const terminalText: Array<[name: string, colour: string]> = [
    ["text", terminal.text],
    ["dim", terminal.dim],
    ...terminal.colours.map((c, n): [string, string] => [`colour ${String(n)}`, c]),
  ];

  it("has the 16 basic colours, in the order of the SGR numbers", () => {
    expect(terminal.colours).toHaveLength(16);
    expect(terminal.colours[0]).toBe("#8A93A3");
    expect(terminal.colours[2]).toBe("#5BE0A4");
    expect(terminal.colours[4]).toBe("#8AB4FF");
    expect(terminal.colours[15]).toBe("#F5F8FC");
    for (const c of Object.values(terminal).flat()) expect(() => parseColour(c)).not.toThrow();
  });

  it.each(terminalText)("%s on the ground", (_name, colour) => {
    expect(contrastRatio(colour, terminal.ground)).toBeGreaterThanOrEqual(4.5);
  });

  // The title bar's state word (green, yellow, dim), the close button (red) and the dim hints sit on the chrome.
  it.each(terminalText)("%s on the chrome", (_name, colour) => {
    expect(contrastRatio(colour, terminal.chrome)).toBeGreaterThanOrEqual(4.5);
  });

  it("draws a bright colour no darker than its normal colour", () => {
    for (let n = 1; n < 7; n++) expect(contrastRatio(terminal.colours[n + 8]!, terminal.ground), `colour ${String(n + 8)}`).toBeGreaterThanOrEqual(contrastRatio(terminal.colours[n]!, terminal.ground));
  });
});
