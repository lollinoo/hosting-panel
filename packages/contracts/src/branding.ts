import { z } from "zod";

// The accent keys are the ones the web theme builds a colour pair for. A web test keeps both lists equal.
export const BRANDING_ACCENT_KEYS = ["blue", "teal", "violet", "rose"] as const;
export const BrandingAccentSchema = z.enum(BRANDING_ACCENT_KEYS);
export type BrandingAccent = z.infer<typeof BrandingAccentSchema>;

// Counted in UTF-16 units, the unit of the input's maxLength, so the field and the API refuse the same text.
export const BRANDING_NAME_MAX = 40;

// Control characters and the bidirectional overrides and isolates, so a name cannot reorder the text
// around it in the tab title or the sidebar. Not \p{Cf}: that would also refuse the joiner inside an emoji.
const NOT_SHOWN = /[\p{Cc}‪-‮⁦-⁩]/u;

export const BrandingNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(BRANDING_NAME_MAX)
  .refine((name) => !NOT_SHOWN.test(name), "The name holds a character that is not shown");

export const BrandingDtoSchema = z.object({
  name: BrandingNameSchema,
  accent: BrandingAccentSchema,
});
export type BrandingDto = z.infer<typeof BrandingDtoSchema>;

export const BrandingInputSchema = z
  .object({ name: BrandingNameSchema, accent: BrandingAccentSchema })
  .strict();
export type BrandingInput = z.infer<typeof BrandingInputSchema>;

// What the panel shows when nothing is stored, and when the web cannot reach the API.
export const DEFAULT_BRANDING: BrandingDto = { name: "Hosting Panel", accent: "blue" };
