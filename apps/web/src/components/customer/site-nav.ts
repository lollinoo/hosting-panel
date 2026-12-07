import type { PlatformCapabilitiesDto } from "@hosting-panel/contracts";
import { findWebSiteType, WEB_SITE_TYPES } from "@/site-types";
import { sitePages, type SiteNavKind, type SitePage } from "./site-pages";

// Server only: the site types hold the cards that read the API with the session, so a browser file must not import this one.
// A server layout calls these and hands the answers to the sidebar as plain data (`SiteNavKind`).

/** The site layout's rule: a type's own pages show only when the server has its tools; a site with no known type is not managed. */
export function siteNavKind(siteType: string | null, caps: PlatformCapabilitiesDto | null | undefined): SiteNavKind {
  const type = findWebSiteType(siteType);
  return { typeTabs: type?.available(caps) ? type.tabs : [], managed: type !== null };
}

/** The pages of a site the list holds. */
export function sitePagesFor(site: { id: string; siteType: string | null }, caps: PlatformCapabilitiesDto | null | undefined): SitePage[] {
  return sitePages(site.id, siteNavKind(site.siteType, caps));
}

/**
 * The pages for a site the list does not hold (a direct link to one the person cannot list, or one created a moment ago): its
 * type is not known here, so every available type's own pages are offered, and the page itself answers for the site.
 */
export function unknownSiteNav(caps: PlatformCapabilitiesDto | null | undefined): SiteNavKind {
  return { typeTabs: Object.values(WEB_SITE_TYPES).filter((type) => type.available(caps)).flatMap((type) => type.tabs), managed: true };
}
