"use client";

import type { SiteNavKind } from "./site-pages";
import { useVisitPath } from "@/components/customer/visit-path";
import { useMemo, type ReactNode } from "react";
import type { AppLink } from "@/components/app-stacks/app-stack-view";
import { SearchProvider } from "@/components/layout/search";
import { customerSearchItems, type SearchGroup } from "@/components/layout/search-index";
import { useMessages } from "@/i18n/provider";

const BLANK: readonly SearchGroup[] = ["pages", "applications"];

/**
 * The customer's search: their pages and their own applications, from the list their layout already read. It reads
 * nothing more. `notifications` is false where the sidebar has no notifications page, and `visit` is true, in a support visit,
 * where the list is "Applications" and not "Your applications" (DESIGN.md, "Customer frame"). An empty query lists the pages
 * and the applications, so a customer sees what they can open before typing.
 */
export function CustomerSearchProvider({
  apps,
  siteNav,
  branding = false,
  notifications = true,
  visit = false,
  children,
}: {
  apps: readonly AppLink[];
  siteNav?: Record<string, SiteNavKind>;
  branding?: boolean;
  notifications?: boolean;
  visit?: boolean;
  children: ReactNode;
}) {
  const visitPath = useVisitPath();
  const m = useMessages();
  const items = useMemo(() => {
    const rows = customerSearchItems(m, apps, { siteNav, branding, notifications, visit });
    return visitPath ? rows.filter((item) => !item.href.startsWith("/account")).map((item) => ({ ...item, href: visitPath + item.href })) : rows;
  }, [m, apps, siteNav, branding, notifications, visit, visitPath]);
  return (
    <SearchProvider items={items} blankGroups={BLANK}>
      {children}
    </SearchProvider>
  );
}
