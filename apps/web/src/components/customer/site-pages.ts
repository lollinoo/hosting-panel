import type { Messages } from "@/i18n";
import type { WebSiteType } from "@/site-types";

// Later steps append tabs here.
export const SITE_TABS: {
  key: "overview" | "domains" | "files" | "database" | "backups" | "logs";
  href: (siteId: string) => string;
}[] = [
  { key: "overview", href: (siteId) => `/sites/${siteId}` },
  { key: "domains", href: (siteId) => `/sites/${siteId}/domains` },
  { key: "files", href: (siteId) => `/sites/${siteId}/files` },
  { key: "database", href: (siteId) => `/sites/${siteId}/database` },
  { key: "backups", href: (siteId) => `/sites/${siteId}/backups` },
  { key: "logs", href: (siteId) => `/sites/${siteId}/logs` },
];

/** One page of a site: the key of its name (`site.tabs`) and its address. */
export type SitePage = { key: keyof Messages["site"]["tabs"]; href: string };

/**
 * What decides the pages of a site, as plain data: the pages of its type that this server can serve, and whether the site is
 * managed at all. A site with no known type is not managed (ADR 0029 §2): every page but the overview is hidden for it. This
 * file holds only types, so the browser can read it. The functions that read the site types (`site-nav.ts`) run on the server.
 */
export type SiteNavKind = { typeTabs: WebSiteType["tabs"]; managed: boolean };

/**
 * The pages of one site, in the order they show: the overview, then the site type's own pages, then the common ones. A site
 * that is not managed has its overview alone.
 */
export function sitePages(siteId: string, kind: SiteNavKind): SitePage[] {
  const overview: SitePage = { key: "overview", href: SITE_TABS[0]!.href(siteId) };
  if (!kind.managed) return [overview];
  return [
    overview,
    ...kind.typeTabs.map((t): SitePage => ({ key: t.key, href: `/sites/${siteId}/${t.path}` })),
    ...SITE_TABS.slice(1).map((t): SitePage => ({ key: t.key, href: t.href(siteId) })),
  ];
}
