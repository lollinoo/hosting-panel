/**
 * The panel's colours, one palette per theme. Components read these through CSS variables and never use a raw
 * colour; `test/theme-contrast.test.ts` holds every pair to WCAG AA, so change a value only with that test green.
 */

export const TOKEN_NAMES = [
  "bg",
  "chrome",
  "surface",
  "surface-2",
  "hover",
  "border",
  "border-soft",
  "border-strong",
  "text",
  "text-2",
  "muted",
  "muted-2",
  "faint",
  "ok",
  "ok-bg",
  "warn",
  "warn-bg",
  "down",
  "down-bg",
  "idle",
  "idle-bg",
  "busy",
  "busy-bg",
  "control-border",
  "on-down",
  "overlay",
] as const;

export type TokenName = (typeof TOKEN_NAMES)[number];

export type Palette = Readonly<Record<TokenName, string>>;

export const light: Palette = {
  bg: "#F5F6F8",
  chrome: "#FFFFFF",
  surface: "#FFFFFF",
  "surface-2": "#F8F9FB",
  hover: "#F0F2F5",
  border: "#E2E5EA",
  "border-soft": "#EEF0F3",
  "border-strong": "#CDD2DA",
  text: "#15181D",
  "text-2": "#3D4450",
  muted: "#4F5866",
  "muted-2": "#5B6472",
  faint: "#6B7380",
  ok: "#126B3E",
  "ok-bg": "#E6F4EC",
  warn: "#8F4D00",
  "warn-bg": "#FDF1E1",
  down: "#B42326",
  "down-bg": "#FCE9E9",
  idle: "#4F5866",
  "idle-bg": "#EEF0F3",
  busy: "#4F5866",
  "busy-bg": "#EEF0F3",
  "control-border": "#858E9C",
  "on-down": "#FFFFFF",
  overlay: "rgba(21, 24, 29, 0.45)",
};

export const dark: Palette = {
  bg: "#10141C",
  chrome: "#0C1018",
  surface: "#161B25",
  "surface-2": "#1B2130",
  hover: "#1C2331",
  border: "#262E3D",
  "border-soft": "#1F2633",
  "border-strong": "#364055",
  text: "#E8ECF3",
  "text-2": "#C9D0DC",
  muted: "#A9B2C3",
  "muted-2": "#A9B2C3",
  faint: "#8A94A6",
  ok: "#5BE0A4",
  "ok-bg": "rgba(91, 224, 164, 0.12)",
  warn: "#F4BC5B",
  "warn-bg": "rgba(244, 188, 91, 0.12)",
  down: "#FF8A8A",
  "down-bg": "rgba(255, 138, 138, 0.12)",
  idle: "#A9B2C3",
  "idle-bg": "rgba(169, 178, 195, 0.12)",
  busy: "#A9B2C3",
  "busy-bg": "rgba(169, 178, 195, 0.12)",
  "control-border": "#6A768C",
  "on-down": "#0D1526",
  overlay: "rgba(5, 7, 10, 0.7)",
};

/**
 * The terminal's palette: one in both themes and under every accent, because a terminal looks like a terminal whatever the
 * panel around it is set to (DESIGN.md "The terminal palette", ADR-0046 C5). It is not a token of a theme: it has no light and
 * no dark value. `colours[n]` is the basic colour of SGR number 30 + n for n up to 7, and of 90 + (n - 8) above that.
 * `test/theme-contrast.test.ts` holds each of them to WCAG AA on the ground.
 */
export const terminal = {
  ground: "#0A0D12",
  chrome: "#12161D",
  border: "#232A36",
  text: "#D7DEE8",
  dim: "#7D8798",
  colours: [
    "#8A93A3",
    "#FF8A8A",
    "#5BE0A4",
    "#F4BC5B",
    "#8AB4FF",
    "#E0A1F7",
    "#6FD8E8",
    "#D7DEE8",
    "#A3ACBB",
    "#FFB3B3",
    "#8EF0C4",
    "#FFD88A",
    "#B3CEFF",
    "#F0C4FF",
    "#A6EEF7",
    "#F5F8FC",
  ],
} as const;

/** The named parts of the terminal palette, as `term-<part>` (`--hp-term-<part>`); the 16 colours are `term-0` to `term-15`. */
export const TERMINAL_PARTS = ["ground", "chrome", "border", "text", "dim"] as const;

export const ACCENT_KEYS = ["blue", "teal", "violet", "rose"] as const;

export type AccentKey = (typeof ACCENT_KEYS)[number];

export const DEFAULT_ACCENT: AccentKey = "blue";

export type AccentPair = { accent: string; onAccent: string };

export const accents: Readonly<Record<AccentKey, { light: AccentPair; dark: AccentPair }>> = {
  blue: {
    light: { accent: "#1F4FD8", onAccent: "#FFFFFF" },
    dark: { accent: "#8AB4FF", onAccent: "#0D1526" },
  },
  teal: {
    light: { accent: "#0F6E66", onAccent: "#FFFFFF" },
    dark: { accent: "#7FD4C8", onAccent: "#0D1526" },
  },
  violet: {
    light: { accent: "#5B3CC4", onAccent: "#FFFFFF" },
    dark: { accent: "#C3A6FF", onAccent: "#0D1526" },
  },
  rose: {
    light: { accent: "#A3245A", onAccent: "#FFFFFF" },
    dark: { accent: "#F0A6C8", onAccent: "#0D1526" },
  },
};

/** `accent-soft` is the accent at this percentage over the surface (the current nav row), written into the CSS as a hex. */
export const ACCENT_SOFT_PERCENT = { light: 10, dark: 14 } as const;

/** The shadcn names the components that are not restyled yet still read, and the token each one follows. */
export const SHADCN_ALIASES = {
  background: "bg",
  foreground: "text",
  card: "surface",
  popover: "surface",
  "card-foreground": "text",
  "popover-foreground": "text",
  primary: "accent",
  "primary-foreground": "on-accent",
  secondary: "surface-2",
  "secondary-foreground": "text",
  "muted-foreground": "muted",
  destructive: "down",
  "destructive-foreground": "on-down",
  input: "control-border",
  ring: "accent",
} as const satisfies Readonly<Record<string, TokenName | "accent" | "on-accent">>;
