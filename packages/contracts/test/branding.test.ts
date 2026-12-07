import { describe, expect, it } from "vitest";
import {
  BRANDING_ACCENT_KEYS,
  BRANDING_NAME_MAX,
  BrandingAccentSchema,
  BrandingInputSchema,
  BrandingNameSchema,
  DEFAULT_BRANDING,
} from "../src/index.js";

describe("branding contracts", () => {
  it("names the four accents in the order the theme lists them", () => {
    expect([...BRANDING_ACCENT_KEYS]).toEqual(["blue", "teal", "violet", "rose"]);
    expect(BrandingAccentSchema.safeParse("teal").success).toBe(true);
    expect(BrandingAccentSchema.safeParse("green").success).toBe(false);
    expect(BrandingAccentSchema.safeParse("").success).toBe(false);
  });

  it("starts from the name and accent the panel always had", () => {
    expect(DEFAULT_BRANDING).toEqual({ name: "Hosting Panel", accent: "blue" });
    expect(BrandingInputSchema.safeParse(DEFAULT_BRANDING).success).toBe(true);
  });

  it("accepts 40 characters and refuses 41", () => {
    expect(BRANDING_NAME_MAX).toBe(40);
    expect(BrandingNameSchema.safeParse("a".repeat(40)).success).toBe(true);
    expect(BrandingNameSchema.safeParse("a".repeat(41)).success).toBe(false);
  });

  it("refuses an empty name and a name made of spaces", () => {
    expect(BrandingNameSchema.safeParse("").success).toBe(false);
    expect(BrandingNameSchema.safeParse("   ").success).toBe(false);
    expect(BrandingNameSchema.safeParse(" \t ").success).toBe(false);
  });

  it("stores the name trimmed, and counts the length after the trim", () => {
    expect(BrandingNameSchema.parse("  Studio Rossi  ")).toBe("Studio Rossi");
    expect(BrandingNameSchema.safeParse(` ${"a".repeat(40)} `).success).toBe(true);
  });

  it("refuses a control character and the bidirectional overrides and isolates", () => {
    for (const bad of ["a\u0007b", "a‮b", "a⁧b", "a‪b", "a⁦b", "a⁩b", "a\nb"]) {
      expect(BrandingNameSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("does not echo the refused name in the error", () => {
    const r = BrandingNameSchema.safeParse("a‮b");
    expect(r.success).toBe(false);
    if (!r.success) expect(JSON.stringify(r.error.issues)).not.toContain("‮");
  });

  it("accepts an accented letter and an emoji, joiner included", () => {
    expect(BrandingNameSchema.parse("Caffè Rossi")).toBe("Caffè Rossi");
    expect(BrandingNameSchema.safeParse("Rossi \u{1F680}").success).toBe(true);
    expect(BrandingNameSchema.safeParse("\u{1F468}‍\u{1F469}‍\u{1F467}").success).toBe(true);
  });

  it("takes exactly a name and an accent", () => {
    expect(BrandingInputSchema.parse({ name: " Rossi ", accent: "rose" })).toEqual({
      name: "Rossi",
      accent: "rose",
    });
    expect(BrandingInputSchema.safeParse({ name: "Rossi" }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ accent: "rose" }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ name: "Rossi", accent: "rose", extra: 1 }).success).toBe(false);
    expect(BrandingInputSchema.safeParse({ name: "Rossi", accent: "pink" }).success).toBe(false);
  });
});
