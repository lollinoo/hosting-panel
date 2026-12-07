"use client";

import { useId } from "react";
import { useParams, usePathname } from "next/navigation";
import { Archive, ArrowLeft, Bell, Database, Folder, Globe, LayoutDashboard, LayoutGrid, ScrollText, UserCog, Wrench, type LucideIcon } from "lucide-react";
import { appHref, type AppLink } from "@/components/app-stacks/app-stack-view";
import { isCurrentPath, NavGroupLabel, NavRow } from "@/components/layout/nav-row";
import type { Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { sitePages, type SiteNavKind, type SitePage } from "./site-pages";

/** The icon of each page of a site. A page added to `site.tabs` needs one here, or the types do not compile. */
const PAGE_ICONS: Record<keyof Messages["site"]["tabs"], LucideIcon> = {
  overview: LayoutDashboard,
  wordpress: Wrench,
  domains: Globe,
  files: Folder,
  database: Database,
  backups: Archive,
  logs: ScrollText,
};

/**
 * The customer's navigation (DESIGN.md, "The shell"). On the list pages it is "Your applications" and the Account group. Inside
 * an application it opens with a way back to the list and a card that names the application, then lists the application's own
 * pages, then the Account group. It is only the `nav`: the `aside` that holds it belongs to the shell.
 *
 * `siteNav` is what each listed site's pages depend on, worked out by the server layout, because the site types may not be read
 * in the browser. `unknownSite` is the answer for a site the list does not hold: no card, and every available type's pages.
 * `notifications` is false in a support visit: the notifications page sends an administrator out of the visit, so its row is not
 * offered (the footer's account menu leaves the item out for the same reason). `visit` is true in the same visit: the list is then
 * "Applications", the customer's, and not "Your applications".
 */
export function CustomerSidebarNav({
  apps,
  siteNav,
  unknownSite,
  notifications = true,
  visit = false,
}: {
  apps: readonly AppLink[];
  siteNav: Readonly<Record<string, SiteNavKind>>;
  unknownSite: SiteNavKind;
  notifications?: boolean;
  visit?: boolean;
}) {
  const m = useMessages();
  const listLabel = visit ? m.apps.nav : m.shell.yourSites;
  const pathname = usePathname();
  const { siteId, stackId } = useParams<{ siteId?: string; stackId?: string }>();
  const accountLabelId = `${useId()}-account`;

  const app =
    siteId !== undefined
      ? apps.find((a) => a.kind === "site" && a.id === siteId)
      : stackId !== undefined
        ? apps.find((a) => a.kind === "stack" && a.id === stackId)
        : undefined;
  // An application that is a stack has its overview alone until it has pages of its own.
  const pages: SitePage[] | null =
    siteId !== undefined
      ? sitePages(siteId, (app && siteNav[app.id]) || unknownSite)
      : stackId !== undefined
        ? [{ key: "overview", href: appHref("stack", stackId) }]
        : null;

  return (
    <nav aria-label={m.shell.navigation}>
      {pages ? (
        <div className="space-y-2">
          <ul className="space-y-0.5">
            <li>
              <NavRow href="/apps" icon={ArrowLeft} label={listLabel} current={false} />
            </li>
          </ul>
          {app ? (
            <div className="rounded-lg border bg-surface px-2.5 py-2">
              <span title={app.name} className="block truncate text-body font-semibold">
                {app.name}
              </span>
              {app.label ? <span className="block truncate text-caption text-muted-2">{app.label}</span> : null}
            </div>
          ) : null}
          <ul aria-label={m.site.tabsLabel} className="space-y-0.5">
            {pages.map((page) => (
              <li key={page.key}>
                {/* The overview stands for its own address only: the other pages are addresses under it. */}
                <NavRow
                  href={page.href}
                  icon={PAGE_ICONS[page.key]}
                  label={m.site.tabs[page.key]}
                  current={isCurrentPath(pathname, page.href, page.key === "overview")}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ul className="space-y-0.5">
          <li>
            <NavRow
              href="/apps"
              icon={LayoutGrid}
              label={listLabel}
              current={isCurrentPath(pathname, "/apps") || pathname === "/sites" || isCurrentPath(pathname, "/sites/new")}
            />
          </li>
        </ul>
      )}
      <div role="group" aria-labelledby={accountLabelId}>
        <NavGroupLabel id={accountLabelId}>{m.shell.account}</NavGroupLabel>
        <ul className="space-y-0.5">
          {notifications ? (
            <li>
              <NavRow href="/account/notifications" icon={Bell} label={m.shell.notifications} current={isCurrentPath(pathname, "/account/notifications", true)} />
            </li>
          ) : null}
          <li>
            <NavRow href="/account" icon={UserCog} label={m.shell.account} current={isCurrentPath(pathname, "/account", true)} />
          </li>
        </ul>
      </div>
    </nav>
  );
}
