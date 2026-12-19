import { cache } from "react";
import {
  cloneDefaultBranding,
  normalizePublicBranding,
  type BrandingDto,
} from "@hosting-panel/contracts";
import { fetchUpstream } from "./upstream";

/** A colour or logo is not worth a slow page: the panel shows its defaults after this long. */
const BRANDING_TIMEOUT_MS = 1500;

/**
 * The panel's public branding, read once per request. The route is public, so it is asked with no session: the
 * sign-in pages need it before anyone has one, and `serverGet` (which sends the session and redirects without one)
 * is the wrong tool. Whatever goes wrong (network, delay, a status other than 200, a body of another shape) the
 * defaults are used, so no page breaks for want of branding. Every field is checked independently with the API's
 * rules so one bad field falls back to its own default while keeping the rest.
 */
export const getBranding = cache(async (): Promise<BrandingDto> => {
  try {
    const res = await fetchUpstream<{ data?: unknown }>("v1/branding", { timeoutMs: BRANDING_TIMEOUT_MS });
    const body = res.ok ? res.data?.data : null;
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return normalizePublicBranding(body as Partial<BrandingDto>);
    }
  } catch {
    // Nothing to report: the defaults are the answer.
  }
  return cloneDefaultBranding();
});
