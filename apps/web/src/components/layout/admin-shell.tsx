"use client";

import { usePathname } from "next/navigation";
import { useBranding } from "@/branding/provider";
import { BrandLogo } from "@/components/shared/brand-mark";
import type { Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { Breadcrumb, type Crumb } from "./breadcrumb";
import { isCurrentPath } from "./nav-row";
import { adminNavGroups, pathOfNavRow, type AdminNavGroup, type AdminNavItem } from "./sidebar-nav";

/** Where `/` sends an administrator, and so where the first crumb leads. */
const ADMIN_HOME = "/admin/hosts";

/**
 * The path to an administrator's page: "Administration", then the sidebar entry the page belongs to. The entry is the one with
 * the longest address that stands for the page, found as the sidebar finds its current row (`pathOfNavRow`), so the crumb and
 * the highlighted row never disagree. It is a link unless the page is the entry itself. The account page is not an entry: it
 * has its own crumb. A page no entry stands for has the first crumb alone. An entry the sidebar hides (the registry logins
 * where application templates are off) still names its page, which shows its header and a notice.
 */
export function adminCrumbs(m: Messages, pathname: string, groups: readonly AdminNavGroup[]): Crumb[] {
  const home: Crumb = { label: m.admin.nav.label, href: ADMIN_HOME };
  if (pathname === "/account") return [home, { label: m.shell.account, href: null }];

  const row = pathOfNavRow(pathname);
  let best: AdminNavItem | null = null;
  for (const group of [...adminNavGroups(true), ...groups]) {
    for (const item of group.items) {
      if (isCurrentPath(row, item.href) && (best === null || item.href.length > best.href.length)) best = item;
    }
  }
  if (best === null) return [{ ...home, href: null }];
  return [home, { label: m.admin.nav[best.key], href: pathname === best.href ? null : best.href }];
}

/** The breadcrumb of the administrator's pages, read from the path as the sidebar reads it. */
export function AdminBreadcrumb({ applicationTemplatesAvailable }: { applicationTemplatesAvailable: boolean }) {
  const pathname = usePathname();
  const m = useMessages();
  return <Breadcrumb items={adminCrumbs(m, pathname, adminNavGroups(applicationTemplatesAvailable))} />;
}

/**
 * The block at the top of the administrator's sidebar: the panel's mark, "Administration", and the address the browser used to
 * reach the server. An administrator has one server and no choice to make, so it is not a control. `serverAddress` is null
 * when the request did not name a usable host: the line is then left out. The mark is the letters of the panel's name, which
 * a screen reader gets whole.
 */
export function AdminSwitcher({ serverAddress }: { serverAddress: string | null }) {
  const m = useMessages();
  const { name, assets, hideNameWithLogo } = useBranding();
  const hasLogo = Boolean(assets.logoLight || assets.logoDark);
  return (
    <div className="flex min-w-0 items-center gap-2.5 p-1.5">
      <BrandLogo name={name} assets={assets} size="sm" decorative />
      <span className="sr-only">{name}</span>
      <div className="min-w-0">
        {!(hasLogo && hideNameWithLogo) ? (
          <p className="truncate text-body font-semibold">{m.admin.nav.label}</p>
        ) : null}
        {serverAddress ? (
          <p className="truncate text-caption text-muted-2" title={`${m.shell.switcher.server} ${serverAddress}`}>
            {m.shell.switcher.server} <span className="font-mono">{serverAddress}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
