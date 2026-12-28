"use client";

import { useId } from "react";
import { usePathname } from "next/navigation";
import { Archive, Bell, Blocks, BrickWall, FileText, Globe, HeartPulse, KeyRound, Mail, Palette, ScrollText, Server, ShieldCheck, Users, type LucideIcon } from "lucide-react";
import type { Messages } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { ACTION_ICON } from "@/components/ui/action-icons";
import { isCurrentPath, NavGroupLabel, NavRow } from "./nav-row";

/** The entries of `admin.nav` that are a page: every key but the landmark's name and the group labels. */
export type AdminNavKey = Exclude<keyof Messages["admin"]["nav"], "label" | "groups">;
export type AdminNavGroupKey = "health" | "hosting" | "traffic" | "services" | "people" | "panel";

export interface AdminNavItem {
  key: AdminNavKey;
  href: string;
  icon: LucideIcon;
}

export interface AdminNavGroup {
  key: AdminNavGroupKey;
  items: AdminNavItem[];
}

/**
 * The administrator's pages in their groups, in the order they show. Health stands alone at the top: it is the page an
 * administrator comes to first, and the one that says whether any of the others needs them. `applicationTemplatesAvailable`:
 * the registry logins serve application images, so their entry is there only where those templates are on.
 */
export function adminNavGroups(applicationTemplatesAvailable: boolean): AdminNavGroup[] {
  return [
    { key: "health", items: [{ key: "health", href: "/admin/health", icon: HeartPulse }] },
    {
      key: "hosting",
      items: [
        { key: "server", href: "/admin/hosts", icon: Server },
        { key: "sites", href: "/admin/sites", icon: Globe },
        { key: "templates", href: "/admin/templates", icon: Blocks },
        ...(applicationTemplatesAvailable ? [{ key: "registryLogins" as const, href: "/admin/registry-logins", icon: KeyRound }] : []),
      ],
    },
    {
      key: "traffic",
      items: [
        { key: "certificates", href: "/admin/certificates", icon: ShieldCheck },
        { key: "firewall", href: "/admin/firewall", icon: BrickWall },
      ],
    },
    {
      key: "services",
      items: [
        { key: "mail", href: "/admin/mail", icon: Mail },
        { key: "backups", href: "/admin/backups", icon: Archive },
        { key: "notifications", href: "/admin/notifications", icon: Bell },
      ],
    },
    {
      key: "people",
      items: [
        { key: "users", href: "/admin/users", icon: Users },
        { key: "audit", href: "/admin/audit", icon: FileText },
        { key: "logs", href: "/admin/logs", icon: ScrollText },
      ],
    },
    {
      key: "panel",
      items: [
        { key: "updates", href: "/admin/updates", icon: ACTION_ICON.update },
        { key: "branding", href: "/admin/branding", icon: Palette },
      ],
    },
  ];
}

/**
 * The path a sidebar row is matched against: an application's own pages (`/admin/apps/<id>`) belong to the Applications row,
 * whose path is `/admin/sites`. The breadcrumb reads it too, so the current row and the crumb never disagree.
 */
export function pathOfNavRow(pathname: string): string {
  return pathname.startsWith("/admin/apps/") ? "/admin/sites" : pathname;
}

/**
 * The administrator's navigation: Health first, then the groups. It is only the `nav`: the `aside` that holds it, with its
 * width, edge and ground, belongs to the layout.
 */
export function SidebarNav({ applicationTemplatesAvailable = false, pendingChanges }: {
  applicationTemplatesAvailable?: boolean; pendingChanges?: number;
}) {
  // An application's own pages (`/admin/apps/<id>`) are listed under Applications, as their breadcrumb names them.
  const pathname = pathOfNavRow(usePathname());
  const t = useMessages().admin.nav;
  const idBase = useId();
  const [health, ...groups] = adminNavGroups(applicationTemplatesAvailable);

  const rows = (group: AdminNavGroup) => (
    <ul className="space-y-0.5">
      {group.items.map(({ key, href, icon }) => (
        <li key={href}>
          <NavRow href={href} icon={icon} label={key === "users" && pendingChanges ? `${t.users} (${pendingChanges})` : t[key]} current={isCurrentPath(pathname, href)} />
        </li>
      ))}
    </ul>
  );

  return (
    <nav aria-label={t.label}>
      {rows(health!)}
      {groups.map((group) => {
        const labelId = `${idBase}-${group.key}`;
        return (
          <div key={group.key} role="group" aria-labelledby={labelId}>
            <NavGroupLabel id={labelId}>{t.groups[group.key as keyof typeof t.groups]}</NavGroupLabel>
            {rows(group)}
          </div>
        );
      })}
    </nav>
  );
}
