/** sRGB channels as floats in 0..255: blending keeps them unrounded, as the browser does before it paints. */
export type Rgb = readonly [number, number, number];

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;
const NUMBER = String.raw`(\d+(?:\.\d*)?|\.\d+)`;
const RGBA = new RegExp(String.raw`^rgba\(\s*${NUMBER}\s*,\s*${NUMBER}\s*,\s*${NUMBER}\s*,\s*${NUMBER}\s*\)$`, "i");

/** Reads `#RRGGBB` and `rgba(r, g, b, a)`, the only two forms the tokens use; anything else throws. */
export function parseColour(c: string): { rgb: Rgb; alpha: number } {
  const hex = HEX.exec(c);
  if (hex) return { rgb: [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)], alpha: 1 };
  const fn = RGBA.exec(c);
  if (fn) {
    const [r, g, b, alpha] = [Number(fn[1]), Number(fn[2]), Number(fn[3]), Number(fn[4])] as const;
    if (r <= 255 && g <= 255 && b <= 255 && alpha <= 1) return { rgb: [r, g, b], alpha };
  }
  throw new Error(`Cannot read the colour "${c}": use #RRGGBB or rgba(r, g, b, a)`);
}

function opaque(c: string | Rgb): Rgb {
  if (typeof c !== "string") return c;
  const { rgb, alpha } = parseColour(c);
  if (alpha !== 1) throw new Error(`The colour "${c}" is translucent: composite it over its background first`);
  return rgb;
}

function blend(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  const channel = (f: number, b: number) => f * alpha + b * (1 - alpha);
  return [channel(fg[0], bg[0]), channel(fg[1], bg[1]), channel(fg[2], bg[2])];
}

/** The colour a translucent `fg` shows over an opaque `bg`. */
export function composite(fg: string, bg: string | Rgb): Rgb {
  const { rgb, alpha } = parseColour(fg);
  return blend(rgb, alpha, opaque(bg));
}

/** CSS `color-mix(in srgb, colour percent%, over)`: the same blend as `composite` at alpha `percent / 100`. */
export function mix(colour: string, percent: number, over: string | Rgb): Rgb {
  return blend(opaque(colour), percent / 100, opaque(over));
}

/** `#RRGGBB` in capitals: each channel rounded to the nearest integer and clamped to 0..255. The one place a blend is rounded, when it is written into the CSS. */
export function toHex(rgb: Rgb): string {
  const channel = (v: number) => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, "0");
  return `#${rgb.map(channel).join("").toUpperCase()}`;
}

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** The WCAG 2 contrast ratio, 1 to 21, whichever colour is the lighter. */
export function contrastRatio(a: string | Rgb, b: string | Rgb): number {
  const [hi, lo] = [luminance(opaque(a)), luminance(opaque(b))].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
