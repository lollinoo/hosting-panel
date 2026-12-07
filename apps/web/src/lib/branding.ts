import { cache } from "react";
import { BrandingAccentSchema, BrandingNameSchema, DEFAULT_BRANDING, type BrandingDto } from "@hosting-panel/contracts";
import { fetchUpstream } from "./upstream";

/** A colour is not worth a slow page: the panel shows its defaults after this long. */
const BRANDING_TIMEOUT_MS = 1500;

/**
 * The panel's name and accent, read once per request. The route is public, so it is asked with no session: the
 * sign-in pages need it before anyone has one, and `serverGet` (which sends the session and redirects without one)
 * is the wrong tool. Whatever goes wrong (network, delay, a status other than 200, a body of another shape) the
 * defaults are used, so no page breaks for want of a name. The two fields are checked on their own, with the rules of
 * the API: one that cannot be shown falls back to its default and keeps the other. The accent comes out as one of the
 * four keys that are safe to write on `<html>`.
 */
export const getBranding = cache(async (): Promise<BrandingDto> => {
  try {
    const res = await fetchUpstream<{ data?: unknown }>("v1/branding", { timeoutMs: BRANDING_TIMEOUT_MS });
    const body = res.ok ? res.data?.data : null;
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const name = BrandingNameSchema.safeParse((body as Record<string, unknown>).name);
      const accent = BrandingAccentSchema.safeParse((body as Record<string, unknown>).accent);
      return {
        name: name.success ? name.data : DEFAULT_BRANDING.name,
        accent: accent.success ? accent.data : DEFAULT_BRANDING.accent,
      };
    }
  } catch {
    // Nothing to report: the defaults are the answer.
  }
  return { ...DEFAULT_BRANDING };
});
