"use client";

import { useVisitPath } from "@/components/customer/visit-path";
import { useParams, usePathname } from "next/navigation";
import { appHref, type AppLink } from "@/components/app-stacks/app-stack-view";
import { Breadcrumb, type Crumb } from "@/components/layout/breadcrumb";
import { isCurrentPath } from "@/components/layout/nav-row";
import type { Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";

/** A crumb that links to `href`, unless the person is on that very page: then it is the page, and not a link. */
const crumb = (label: string, href: string, pathname: string): Crumb => ({ label, href: pathname === href ? null : href });

/**
 * The path to a customer's page: the root ("Your applications", or "Account" on the account pages), then the application, then
 * its page. In a support visit (`visit`) the list is "Applications": it is the customer's, not the administrator's own. Each step but the page the person is on is a link. The application is named from the list the layout read; one the
 * list does not hold has no name, so its crumb is left out. A site's page is named by the first part of its address after the
 * site: every page's address is the name of its key in `site.tabs`, as the sidebar's pages are (`site-pages.ts`).
 */
export function customerCrumbs(m: Messages, pathname: string, params: { siteId?: string; stackId?: string }, apps: readonly AppLink[], visit = false): Crumb[] {
  if (isCurrentPath(pathname, "/account")) {
    const account = crumb(m.shell.account, "/account", pathname);
    if (isCurrentPath(pathname, "/account/branding")) return [account, crumb(m.admin.nav.branding, "/account/branding", pathname)];
    if (!isCurrentPath(pathname, "/account/notifications")) return [account];
    return [crumb(m.shell.account, "/account", "/account/notifications"), crumb(m.shell.notifications, "/account/notifications", pathname)];
  }

  const list = (isPage: boolean): Crumb => ({ label: visit ? m.apps.nav : m.shell.yourSites, href: isPage ? null : "/apps" });
  if (isCurrentPath(pathname, "/apps/new") || isCurrentPath(pathname, "/sites/new")) return [list(false), { label: m.shell.newSite, href: null }];

  if (params.siteId !== undefined) {
    const id = params.siteId;
    const home = appHref("site", id);
    const app = apps.find((a) => a.kind === "site" && a.id === id);
    const segment = pathname.startsWith(`${home}/`) ? pathname.slice(home.length + 1).split("/")[0] : undefined;
    const key = segment !== undefined && segment !== "overview" && Object.hasOwn(m.site.tabs, segment) ? (segment as keyof Messages["site"]["tabs"]) : null;
    return [
      list(false),
      ...(app ? [crumb(app.name, home, pathname)] : []),
      ...(key ? [crumb(m.site.tabs[key], `${home}/${key}`, pathname)] : []),
    ];
  }

  if (params.stackId !== undefined) {
    const id = params.stackId;
    const app = apps.find((a) => a.kind === "stack" && a.id === id);
    const home = appHref("stack", id);
    const segment = pathname.startsWith(`${home}/`) ? pathname.slice(home.length + 1).split("/")[0] : undefined;
    const key = segment !== undefined && segment !== "overview" && Object.hasOwn(m.apps.pages, segment) ? (segment as keyof Messages["apps"]["pages"]) : null;
    return [list(false), ...(app ? [crumb(app.name, home, pathname)] : []), ...(key ? [crumb(m.apps.pages[key], `${home}/${key}`, pathname)] : [])];
  }

  return [list(pathname === "/apps" || pathname === "/sites")];
}

/** The breadcrumb of the customer's pages, read from the path and the address parameters the sidebar reads. */
export function CustomerBreadcrumb({ apps, visit = false }: { apps: readonly AppLink[]; visit?: boolean }) {
  const visitPath = useVisitPath();
  const path = usePathname();
  const pathname = visitPath && path.startsWith(visitPath) ? path.slice(visitPath.length) : path;
  const params = useParams<{ siteId?: string; stackId?: string }>();
  const m = useMessages();
  return <Breadcrumb items={customerCrumbs(m, pathname, params, apps, visit)} />;
}
