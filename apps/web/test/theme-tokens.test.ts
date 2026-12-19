import fs from "node:fs";
import path from "node:path";
import { BRANDING_ACCENT_KEYS, BRANDING_EMAIL_ACCENTS, DEFAULT_BRANDING } from "@hosting-panel/contracts";
import { describe, expect, it } from "vitest";
import { mix, toHex } from "@/theme/contrast";
import { tokenCss, tokenRules } from "@/theme/token-css";
import {
  ACCENT_KEYS,
  ACCENT_SOFT_PERCENT,
  accents,
  DEFAULT_ACCENT,
  dark,
  light,
  SHADCN_ALIASES,
  terminal,
  TERMINAL_PARTS,
  TOKEN_NAMES,
  type AccentKey,
} from "@/theme/tokens";

const webRoot = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(webRoot, rel), "utf-8");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : /\.tsx?$/.test(e.name) ? [full] : [];
  });
}
const sourceFiles = () => walk(path.join(webRoot, "src")).map((f) => path.relative(webRoot, f));

// bg-accent with a state in front and no opacity after it: shadcn's old hover ground. `bg-accent` and `hover:bg-accent/90` stay.
const RETIRED_STATE_ACCENT = /(?:hover|focus|focus-visible|aria-[\w-]+|data-\[[^\]]+\]|\[[^\]]+\]):bg-accent(?![\w/-])/;

/** The bodies of the `@layer <name> { ... }` blocks of a stylesheet. Braces are matched, so a rule inside a block does not end it. */
function layerBodies(css: string, name: string): string[] {
  const bodies: string[] = [];
  for (const opening of css.matchAll(new RegExp(`@layer\\s+${name}\\s*\\{`, "g"))) {
    const from = opening.index + opening[0].length;
    let depth = 1;
    let at = from;
    for (; at < css.length && depth > 0; at++) depth += css[at] === "{" ? 1 : css[at] === "}" ? -1 : 0;
    bodies.push(css.slice(from, at - 1));
  }
  return bodies;
}

// The reset that gives every box and pseudo-element the panel's border colour: one rule of its own, with these selectors in any order.
const BORDER_SELECTORS = ["*", "::after", "::before", "::backdrop", "::file-selector-button"].sort();
// A rule that starts the block or follows another one, and whose only declaration is the border colour (its last `;` is optional).
const BORDER_DECLARATION = /(?<=^|\})\s*([^{}]+?)\s*\{\s*border-color:\s*var\(--hp-border\)\s*;?\s*\}/g;

/** The selectors of a rule, one by one and sorted, so the order they were written in does not matter. */
const selectorsOf = (list: string): string[] => list.split(",").map((selector) => selector.trim()).sort();

/**
 * Whether a base layer holds the border rule. Other rules beside it, other base layers and comments (those first, so a brace
 * in one does not end a block, and a rule inside one does not count) do not matter.
 */
const paintsBorders = (css: string): boolean =>
  layerBodies(css.replace(/\/\*[\s\S]*?\*\//g, ""), "base").some((body) =>
    [...body.matchAll(BORDER_DECLARATION)].some(([, list]) => selectorsOf(list!).join("\n") === BORDER_SELECTORS.join("\n")),
  );

function rule(selector: string, media?: string) {
  const found = tokenRules().find((r) => r.selector === selector && r.media === media);
  if (!found) throw new Error(`no rule for ${selector}${media ? ` in ${media}` : ""}`);
  return found;
}

// The light group: the page's own, and any element that chooses the light theme (the branding preview in a dark page).
const LIGHT = ':root, [data-theme="light"]';
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

type Element = { theme: string; accent?: string; root?: boolean };

/**
 * The custom properties an element ends up with from the generated rules alone: the highest specificity wins, and
 * at equal specificity the later rule (no rule here is !important). Each selector is a list of `:root` and
 * `[attr="value"]` parts, which is all token-css.ts writes; anything else would be left over and throw.
 */
function resolve(el: Element, osDark = false): Record<string, string> {
  const attrs: Record<string, string> = { "data-theme": el.theme, ...(el.accent ? { "data-accent": el.accent } : {}) };
  const won: Record<string, { value: string; spec: number; order: number }> = {};
  tokenRules().forEach((r, order) => {
    if (r.media !== undefined && !(r.media === DARK_MEDIA_QUERY && osDark)) return;
    for (const selector of r.selector.split(",").map((part) => part.trim())) {
      const parts = [...selector.matchAll(/:root|\[([\w-]+)="([^"]*)"\]/g)];
      if (parts.map((p) => p[0]).join("") !== selector) throw new Error(`cannot read the selector ${selector}`);
      const matches = parts.every((p) => (p[0] === ":root" ? el.root === true : attrs[p[1]!] === p[2]));
      if (!matches) continue;
      for (const [prop, value] of Object.entries(r.decls)) {
        const prior = won[prop];
        if (!prior || parts.length > prior.spec || (parts.length === prior.spec && order > prior.order)) {
          won[prop] = { value, spec: parts.length, order };
        }
      }
    }
  });
  return Object.fromEntries(Object.entries(won).map(([prop, { value }]) => [prop, value]));
}

describe("the generated token CSS", () => {
  it("tokens.css is generated from tokens.ts", async () => {
    await expect(tokenCss()).toMatchFileSnapshot("../src/app/tokens.css");
  });

  it("globals.css imports the generated tokens", () => {
    expect(read("src/app/globals.css")).toContain('@import "./tokens.css";');
  });

  it("paints a plain border with --hp-border, which Tailwind 4 would leave to the text colour", () => {
    expect(paintsBorders(read("src/app/globals.css"))).toBe(true);
  });

  describe("the check of that rule", () => {
    const BORDER = "*, ::after, ::before, ::backdrop, ::file-selector-button { border-color: var(--hp-border); }";
    const base = (...rules: string[]) => `@layer base {\n  ${rules.join("\n  ")}\n}`;

    it("holds with other rules in the same layer, before or after it, and with another base layer", () => {
      expect(paintsBorders(base(BORDER))).toBe(true);
      expect(paintsBorders(base(BORDER, "html { scroll-padding-top: 3.5rem; }"))).toBe(true);
      expect(paintsBorders(base("html { scroll-padding-top: 3.5rem; }", BORDER))).toBe(true);
      expect(paintsBorders(`${base("html { color: red; }")}\n${base(BORDER)}`)).toBe(true);
    });

    it("holds with a comment before it, inside it or after it, even one that holds a brace", () => {
      expect(paintsBorders(base("/* Tailwind 4 leaves borders to currentcolor. */", BORDER))).toBe(true);
      expect(paintsBorders(base(BORDER, "/* the reset above is the panel's */"))).toBe(true);
      expect(paintsBorders(base("/* a note with a } and a { in it */", BORDER))).toBe(true);
      expect(paintsBorders(base(BORDER.replace("{ ", "{ /* the colour */ ")))).toBe(true);
      expect(paintsBorders(base("html { scroll-padding-top: 3.5rem; } /* kept */", BORDER))).toBe(true);
    });

    it("holds with the selectors in another order, and without the last semicolon", () => {
      const selectors = ["*", "::after", "::before", "::backdrop", "::file-selector-button"];
      const reordered = [[...selectors].reverse(), [...selectors.slice(1), selectors[0]!], ["::before", "::after", "*", "::file-selector-button", "::backdrop"]];
      for (const order of reordered) expect(paintsBorders(base(`${order.join(", ")} { border-color: var(--hp-border); }`)), order.join()).toBe(true);
      expect(paintsBorders(base(BORDER.replace("; }", " }")))).toBe(true);
      expect(paintsBorders(base(`/* both */ ${BORDER.replace("*, ::after", "::after, *").replace("; }", " }")}`))).toBe(true);
      expect(paintsBorders(base("*,::after,::before,::backdrop,::file-selector-button{border-color:var(--hp-border)}"))).toBe(true);
    });

    it("fails when the rule is gone, or is not the rule it was", () => {
      expect(paintsBorders(base("html { scroll-padding-top: 3.5rem; }"))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("var(--hp-border)", "currentcolor")))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("var(--hp-border)", "var(--hp-muted)")))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("::backdrop, ", "")))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("border-color", "outline-color")))).toBe(false);
    });

    it("fails when the rule is only in a comment, or holds other selectors, or paints another colour without the semicolon", () => {
      expect(paintsBorders(base(`/* ${BORDER} */`))).toBe(false);
      expect(paintsBorders(base(".card * { border-color: var(--hp-border); }"))).toBe(false);
      expect(paintsBorders(base("/* the reset */", ".card *, ::after { border-color: var(--hp-border); }"))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("*, ", "*, .card, ")))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("*, ", "")))).toBe(false);
      expect(paintsBorders(base(BORDER.replace("var(--hp-border); }", "currentcolor }")))).toBe(false);
    });

    it("fails when the rule is outside a base layer, or in another layer", () => {
      expect(paintsBorders(`${BORDER}\n${base("html { color: red; }")}`)).toBe(false);
      expect(paintsBorders(`@layer components {\n  ${BORDER}\n}`)).toBe(false);
      expect(paintsBorders(base(`.card ${BORDER}`))).toBe(false);
    });
  });

  it.each([...TOKEN_NAMES, "accent", "on-accent", "accent-soft"])("%s is a Tailwind colour", (n) => {
    expect(tokenCss()).toContain(`--color-${n}: var(--hp-${n});`);
  });

  it.each(Object.entries(SHADCN_ALIASES))("shadcn %s reads %s", (alias, token) => {
    expect(tokenCss()).toContain(`--color-${alias}: var(--hp-${token});`);
  });

  it("declares every light value on :root and on any element that chooses the light theme, and every dark value for dark and system", () => {
    for (const n of TOKEN_NAMES) {
      expect(rule(LIGHT).decls[`--hp-${n}`]).toBe(light[n]);
      expect(rule('[data-theme="dark"]').decls[`--hp-${n}`]).toBe(dark[n]);
      expect(rule('[data-theme="system"]', "(prefers-color-scheme: dark)").decls[`--hp-${n}`]).toBe(dark[n]);
    }
  });

  describe("the terminal palette (ADR-0046 C5)", () => {
    const names = [...TERMINAL_PARTS, ...terminal.colours.map((_, n) => String(n))];
    const value = (name: string): string => (name in terminal ? terminal[name as (typeof TERMINAL_PARTS)[number]] : terminal.colours[Number(name)]!);

    it("is declared on :root, in the light group, with the values of tokens.ts", () => {
      expect(names).toHaveLength(5 + 16);
      for (const n of names) expect(rule(LIGHT).decls[`--hp-term-${n}`], n).toBe(value(n));
    });

    it("has no dark value and no accent value: no other rule declares it", () => {
      const others = tokenRules().filter((r) => !(r.selector === LIGHT && r.media === undefined));
      expect(others.filter((r) => Object.keys(r.decls).some((k) => k.startsWith("--hp-term-")))).toEqual([]);
    });

    it.each(names)("term-%s is a Tailwind colour", (n) => {
      expect(tokenCss()).toContain(`--color-term-${n}: var(--hp-term-${n});`);
    });
  });

  it("follows the OS only inside the media query, with no script", () => {
    expect(tokenRules().filter((r) => r.selector.includes('"system"') && r.media !== "(prefers-color-scheme: dark)")).toEqual([]);
  });

  it("puts nothing but the system theme inside the media query", () => {
    expect(tokenRules().filter((r) => r.media && !r.selector.includes('"system"'))).toEqual([]);
  });

  it("gives an accent its own pair in each theme", () => {
    // order: light accent < dark default < dark accent, so the attribute pair wins
    const at = (s: string, m?: string) => tokenRules().findIndex((r) => r.selector === s && r.media === m);
    expect(at('[data-accent="rose"]')).toBeLessThan(at('[data-theme="dark"]'));
    expect(at('[data-theme="dark"]')).toBeLessThan(at('[data-theme="dark"][data-accent="rose"]'));
    expect(rule('[data-theme="dark"][data-accent="rose"]').decls["--hp-accent"]).toBe(accents.rose.dark.accent);
    expect(rule('[data-theme="system"][data-accent="rose"]', "(prefers-color-scheme: dark)").decls["--hp-on-accent"]).toBe(
      accents.rose.dark.onAccent,
    );
    expect(rule('[data-accent="rose"]').decls["--hp-accent"]).toBe(accents.rose.light.accent);
  });

  it("tokens.css holds no color-mix", () => {
    expect(tokenCss()).not.toContain("color-mix(");
  });

  describe("each accent and theme carries its own soft hex", () => {
    const DARK_MEDIA = "(prefers-color-scheme: dark)";
    // The three rules that give an accent in a theme: the light rule, the chosen dark one, and "system" inside the OS media query.
    const rulesFor = (key: AccentKey) => {
      const attr = key === DEFAULT_ACCENT ? "" : `[data-accent="${key}"]`;
      return [
        { theme: "light", palette: light, selector: key === DEFAULT_ACCENT ? LIGHT : attr, media: undefined },
        { theme: "dark", palette: dark, selector: `[data-theme="dark"]${attr}`, media: undefined },
        { theme: "dark", palette: dark, selector: `[data-theme="system"]${attr}`, media: DARK_MEDIA },
      ] as const;
    };

    it.each(ACCENT_KEYS.flatMap((key) => rulesFor(key).map((r) => [key, r.selector, r.media ?? "no media", r] as const)))(
      "%s in %s (%s)",
      (key, _selector, _media, { theme, palette, selector, media }) => {
        const { decls } = rule(selector, media);
        expect(decls["--hp-accent"]).toBe(accents[key][theme].accent);
        expect(decls["--hp-accent-soft"]).toBe(toHex(mix(accents[key][theme].accent, ACCENT_SOFT_PERCENT[theme], palette.surface)));
      },
    );

    it("covers every rule that declares --hp-accent, and each of them declares --hp-accent-soft", () => {
      const withAccent = tokenRules().filter((r) => "--hp-accent" in r.decls);
      expect(withAccent).toHaveLength(ACCENT_KEYS.length * 3);
      for (const r of withAccent) expect(r.decls["--hp-accent-soft"], r.selector).toMatch(/^#[0-9A-F]{6}$/);
    });
  });

  it("declares the overlay token in both themes, as a translucent scrim over the page", () => {
    expect(light.overlay).toBe("rgba(21, 24, 29, 0.45)");
    expect(dark.overlay).toBe("rgba(5, 7, 10, 0.7)");
    expect(rule(LIGHT).decls["--hp-overlay"]).toBe(light.overlay);
    expect(rule('[data-theme="dark"]').decls["--hp-overlay"]).toBe(dark.overlay);
    expect(rule('[data-theme="system"]', "(prefers-color-scheme: dark)").decls["--hp-overlay"]).toBe(dark.overlay);
    expect(tokenCss()).toContain("--color-overlay: var(--hp-overlay);");
  });

  it("makes dark: follow the chosen theme, not the OS alone", () => {
    const css = tokenCss();
    expect(css).toContain('&:where([data-theme="dark"], [data-theme="dark"] *)');
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*&:where\(\[data-theme="system"\]/);
  });

  it("retires the shadcn names whose meaning changed", () => {
    expect(tokenCss()).not.toContain("--color-accent-foreground");
    expect(sourceFiles().filter((f) => /(?<![\w-])bg-muted(?![\w-])|accent-foreground/.test(read(f)))).toEqual([]);
  });

  it("retires a state-prefixed bg-accent, which was the hover ground before accent became the brand colour", () => {
    expect(sourceFiles().filter((f) => RETIRED_STATE_ACCENT.test(read(f)))).toEqual([]);
  });

  it("tells a retired state-prefixed bg-accent from a filled accent", () => {
    for (const retired of ["hover:bg-accent", "focus:bg-accent", "aria-selected:bg-accent", "data-[state=open]:bg-accent"]) {
      expect(RETIRED_STATE_ACCENT.test(`"${retired} text-foreground"`), retired).toBe(true);
    }
    for (const kept of ["bg-accent text-on-accent", "bg-accent hover:bg-accent/90", "hover:bg-accent-soft"]) {
      expect(RETIRED_STATE_ACCENT.test(`"${kept}"`), kept).toBe(false);
    }
  });

  it("fills a raised primitive with surface, never with the page ground", () => {
    const ground = /(?<![\w-])bg-background(?![\w-])/;
    for (const f of ["button", "dialog", "alert"]) expect(read(`src/components/ui/${f}.tsx`), f).not.toMatch(ground);
  });

  it("lifts the selected tab chip above its track, in the tab primitive and in the link tabs that share its classes", () => {
    const tabs = read("src/components/ui/tabs.tsx");
    expect(tabs).toContain("bg-background p-1");
    expect(tabs).toContain("data-[state=active]:bg-surface ");
    expect(tabs).toContain("aria-[current=page]:bg-surface");
    // The backups page draws no custom tab chip of its own (now uses Catalog + Drawer).
    const backups = read("src/app/admin/backups/page.tsx");
    expect(backups).not.toContain("bg-background p-1");
    expect(backups).not.toContain("bg-surface");
  });
});

describe("an element that sets data-theme and data-accent shows that pair, whatever the page around it is", () => {
  const themes = [
    ["light", light],
    ["dark", dark],
  ] as const;
  const every = ACCENT_KEYS.flatMap((accent) => themes.map(([theme, palette]) => [accent, theme, palette] as const));

  it.each(every)("%s in the %s theme, on a box inside another page", (accent, theme, palette) => {
    const got = resolve({ theme, accent });
    expect(got["--hp-accent"]).toBe(accents[accent][theme].accent);
    expect(got["--hp-on-accent"]).toBe(accents[accent][theme].onAccent);
    expect(got["--hp-accent-soft"]).toBe(toHex(mix(accents[accent][theme].accent, ACCENT_SOFT_PERCENT[theme], palette.surface)));
    expect(got["color-scheme"]).toBe(theme);
    // Every token is its own, so nothing is left to inherit from a page in the other theme.
    for (const n of TOKEN_NAMES) expect(got[`--hp-${n}`], n).toBe(palette[n]);
  });

  it.each(every)("%s in the %s theme, on the page itself", (accent, theme) => {
    // The terminal palette is the exception: it is declared for the page alone and has one value for both themes, so a
    // box in the dark theme inherits it from the page instead of declaring it again.
    const own = (decls: Record<string, string>) => Object.fromEntries(Object.entries(decls).filter(([prop]) => !prop.startsWith("--hp-term-")));
    const page = resolve({ theme, accent, root: true });
    expect(own(page)).toEqual(own(resolve({ theme, accent })));
  });

  it("holds for the page that follows the OS, which is the one place the choice depends on something else", () => {
    for (const accent of ACCENT_KEYS) {
      expect(resolve({ theme: "system", accent, root: true })["--hp-accent"], accent).toBe(accents[accent].light.accent);
      expect(resolve({ theme: "system", accent, root: true }, true)["--hp-accent"], accent).toBe(accents[accent].dark.accent);
    }
  });

  it("keeps the light group first and the dark rules after every light accent", () => {
    // The light group is first, and the dark rules (more specific for an accent) come after it.
    const order = tokenRules().map((r) => r.selector);
    expect(order.indexOf(LIGHT)).toBe(0);
    expect(order.indexOf('[data-theme="dark"]')).toBeGreaterThan(order.lastIndexOf('[data-accent="rose"]'));
  });
});

describe("the accents an administrator can store", () => {
  it("are the accents the theme builds a colour pair for, in the same order", () => {
    expect([...ACCENT_KEYS]).toEqual([...BRANDING_ACCENT_KEYS]);
  });

  it("start from the accent the theme treats as its default", () => {
    expect(DEFAULT_BRANDING.accent).toBe(DEFAULT_ACCENT);
  });

  it("keep email accent hex values in sync with light theme accent tokens", () => {
    for (const key of ACCENT_KEYS) {
      expect(BRANDING_EMAIL_ACCENTS[key].accent, key).toBe(accents[key].light.accent);
      expect(BRANDING_EMAIL_ACCENTS[key].onAccent, key).toBe(accents[key].light.onAccent);
    }
  });
});
