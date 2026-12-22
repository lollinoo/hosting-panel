"use client";

import Link from "@/components/customer/visit-path";
import type { LucideIcon } from "lucide-react";
import { FOCUS_RING } from "@/components/ui/focus";
import { cn } from "@/lib/utils";

/**
 * Whether a nav row stands for the page at `pathname`: the row's own path, or a page under it (`/admin/sites/s1` is under
 * `/admin/sites`, `/admin/sitesx` is not). An `exact` row stands for its own path only, for a row that has pages of its own
 * under it that are listed as rows too.
 */
export function isCurrentPath(pathname: string, href: string, exact = false): boolean {
  return pathname === href || (!exact && pathname.startsWith(href + "/"));
}

/**
 * One row of a sidebar (DESIGN.md, "The shell"): an icon and a label that is cut with an ellipsis when it is too long. The
 * current row is the accent on its soft ground, and says so to assistive technology with `aria-current`.
 */
export function NavRow({ href, icon: Icon, label, current }: { href: string; icon: LucideIcon; label: string; current: boolean }) {
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "group flex h-8.5 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-body font-medium transition-colors",
        FOCUS_RING,
        current ? "bg-accent-soft text-accent" : "text-text-2 hover:bg-hover hover:text-foreground",
      )}
    >
      <Icon aria-hidden className={cn("size-4 shrink-0", current ? "text-accent" : "text-faint group-hover:text-text-2")} />
      <span className="truncate">{label}</span>
    </Link>
  );
}

/** The small heading of a group of rows. The group names itself by it (`aria-labelledby` its `id`). */
export function NavGroupLabel({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} className="px-2.5 pt-4.5 pb-1.5 text-label text-faint">
      {children}
    </p>
  );
}
