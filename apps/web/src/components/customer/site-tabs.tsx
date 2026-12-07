"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { WebSiteType } from "@/site-types";
import { sitePages } from "./site-pages";

// Route tabs are page links, so they are a nav with aria-current rather than an ARIA tablist.
// The site type's own tabs follow the overview; the layout passes them as plain data.
// A site with no known type is not managed (ADR 0029 §2): every tab but the overview is hidden for it.
export function SiteTabs({
  siteId,
  typeTabs = [],
  managed = true,
}: {
  siteId: string;
  typeTabs?: WebSiteType["tabs"];
  managed?: boolean;
}) {
  const m = useMessages();
  const pathname = usePathname();

  const tabs = sitePages(siteId, { typeTabs, managed });

  return (
    <nav aria-label={m.site.tabsLabel} className="border-b">
      <ul className="-mb-px flex gap-6">
        {tabs.map((tab, i) => {
          const href = tab.href;
          const active = pathname === href || (i > 0 && pathname.startsWith(`${href}/`));
          return (
            <li key={tab.key}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-block border-b-2 px-1 pb-3 text-sm font-medium transition-colors",
                  active
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {m.site.tabs[tab.key]}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
