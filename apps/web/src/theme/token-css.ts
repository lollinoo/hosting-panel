import { mix, toHex } from "./contrast";
import {
  ACCENT_KEYS,
  ACCENT_SOFT_PERCENT,
  accents,
  DEFAULT_ACCENT,
  SHADCN_ALIASES,
  TERMINAL_PARTS,
  TOKEN_NAMES,
  dark,
  light,
  terminal,
  type AccentKey,
  type Palette,
} from "./tokens";

export type CssRule = { selector: string; media?: string; decls: Readonly<Record<string, string>> };

type Theme = "light" | "dark";

const HEADER =
  "/* Generated from src/theme/tokens.ts by test/theme-tokens.test.ts. Do not edit: change tokens.ts, then run vitest on that test with -u. */";
const DARK_MEDIA = "(prefers-color-scheme: dark)";
/**
 * The light group is for the page and for any element that chooses it with `data-theme="light"`, so a preview of
 * the light theme can sit inside a dark page. That element declares every token itself, so it inherits none from
 * the page. A light accent needs no selector of its own for this: its bare `[data-accent]` rule follows the light
 * group at the same specificity, and no dark rule matches an element whose `data-theme` is "light".
 */
const LIGHT_SELECTOR = ':root, [data-theme="light"]';
/** The accent names that are Tailwind colours next to the tokens: `bg-accent text-on-accent`. */
const ACCENT_COLOURS = ["accent", "on-accent", "accent-soft"] as const;

/** `dark:` follows the chosen theme; only "system" falls back to the OS, and only inside the media query. */
const DARK_VARIANT = `@custom-variant dark {
  &:where([data-theme="dark"], [data-theme="dark"] *) { @slot; }
  @media ${DARK_MEDIA} {
    &:where([data-theme="system"], [data-theme="system"] *) { @slot; }
  }
}`;

/** The accent and its text colour, and the soft accent as a hex: the accent at its percentage over the theme's surface. */
function accentPair(key: AccentKey, theme: Theme): Record<string, string> {
  const { accent, onAccent } = accents[key][theme];
  const surface = (theme === "light" ? light : dark).surface;
  return {
    "--hp-accent": accent,
    "--hp-on-accent": onAccent,
    "--hp-accent-soft": toHex(mix(accent, ACCENT_SOFT_PERCENT[theme], surface)),
  };
}

/** The terminal's palette: declared once, in the light group (which holds `:root`), because it has no dark value and no accent. */
function terminalDecls(): Record<string, string> {
  const decls: Record<string, string> = {};
  for (const part of TERMINAL_PARTS) decls[`--hp-term-${part}`] = terminal[part];
  terminal.colours.forEach((colour, n) => (decls[`--hp-term-${String(n)}`] = colour));
  return decls;
}

function themeDecls(theme: Theme, palette: Palette): Record<string, string> {
  const decls: Record<string, string> = { "color-scheme": theme };
  for (const name of TOKEN_NAMES) decls[`--hp-${name}`] = palette[name];
  Object.assign(decls, accentPair(DEFAULT_ACCENT, theme));
  return decls;
}

/** The dark rules for one value of `data-theme`: the theme itself, then each other accent over it. */
function darkRules(theme: string, media?: string): CssRule[] {
  const rules: CssRule[] = [{ selector: `[data-theme="${theme}"]`, decls: themeDecls("dark", dark) }];
  for (const key of ACCENT_KEYS.filter((k) => k !== DEFAULT_ACCENT)) {
    rules.push({ selector: `[data-theme="${theme}"][data-accent="${key}"]`, decls: accentPair(key, "dark") });
  }
  return media === undefined ? rules : rules.map((r) => ({ ...r, media }));
}

/** The rules in cascade order: each later group overrides the earlier one at equal or lower specificity. */
export function tokenRules(): CssRule[] {
  const rules: CssRule[] = [{ selector: LIGHT_SELECTOR, decls: { ...themeDecls("light", light), ...terminalDecls() } }];
  for (const key of ACCENT_KEYS.filter((k) => k !== DEFAULT_ACCENT)) {
    rules.push({ selector: `[data-accent="${key}"]`, decls: accentPair(key, "light") });
  }
  // The dark theme is declared twice: for the chosen "dark", and for "system" inside the OS media query.
  return [...rules, ...darkRules("dark"), ...darkRules("system", DARK_MEDIA)];
}

function block(selector: string, decls: Readonly<Record<string, string>>, indent: string): string {
  const lines = Object.entries(decls).map(([prop, value]) => `${indent}  ${prop}: ${value};`);
  return [`${indent}${selector} {`, ...lines, `${indent}}`].join("\n");
}

function themeBlock(): string {
  const colours = [...TOKEN_NAMES, ...ACCENT_COLOURS].map((n) => `  --color-${n}: var(--hp-${n});`);
  const termNames = [...TERMINAL_PARTS, ...terminal.colours.map((_, n) => String(n))].map((n) => `  --color-term-${n}: var(--hp-term-${n});`);
  const aliases = Object.entries(SHADCN_ALIASES).map(([alias, token]) => `  --color-${alias}: var(--hp-${token});`);
  return ["@theme inline {", ...colours, ...termNames, ...aliases, "}"].join("\n");
}

/** Rules that follow each other and share a media query go in one `@media` block. */
function rulesCss(rules: readonly CssRule[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rules.length; ) {
    const media = rules[i]!.media;
    let end = i;
    while (end < rules.length && rules[end]!.media === media) end++;
    const run = rules.slice(i, end);
    out.push(
      media === undefined
        ? run.map((r) => block(r.selector, r.decls, "")).join("\n\n")
        : [`@media ${media} {`, run.map((r) => block(r.selector, r.decls, "  ")).join("\n\n"), "}"].join("\n"),
    );
    i = end;
  }
  return out;
}

export function tokenCss(): string {
  return [HEADER, DARK_VARIANT, themeBlock(), ...rulesCss(tokenRules())].join("\n\n") + "\n";
}
