"use client";

import { useMemo, type ReactNode } from "react";
import type { AppLink } from "@/components/app-stacks/app-stack-view";
import { SearchProvider } from "@/components/layout/search";
import { customerSearchItems, type SearchGroup } from "@/components/layout/search-index";
import { useMessages } from "@/i18n/provider";

const BLANK: readonly SearchGroup[] = ["pages", "applications"];

/**
 * The customer's search: their pages and their own applications, from the list their layout already read. It reads
 * nothing more. `notifications` is false where the sidebar has no notifications page (a support visit). An empty query lists
 * the pages and the applications, so a customer sees what they can open before typing.
 */
export function CustomerSearchProvider({ apps, notifications = true, children }: { apps: readonly AppLink[]; notifications?: boolean; children: ReactNode }) {
  const m = useMessages();
  const items = useMemo(() => customerSearchItems(m, apps, { notifications }), [m, apps, notifications]);
  return (
    <SearchProvider items={items} blankGroups={BLANK}>
      {children}
    </SearchProvider>
  );
}
