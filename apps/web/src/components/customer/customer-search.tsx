"use client";

import { useMemo, type ReactNode } from "react";
import type { AppLink } from "@/components/app-stacks/app-stack-view";
import { SearchProvider } from "@/components/layout/search";
import { customerSearchItems } from "@/components/layout/search-index";
import { useMessages } from "@/i18n/provider";

/**
 * The customer's search: their pages and their own applications, from the list their layout already read. It reads
 * nothing more. `notifications` is false where the sidebar has no notifications page (a support visit).
 */
export function CustomerSearchProvider({ apps, notifications = true, children }: { apps: readonly AppLink[]; notifications?: boolean; children: ReactNode }) {
  const m = useMessages();
  const items = useMemo(() => customerSearchItems(m, apps, { notifications }), [m, apps, notifications]);
  return <SearchProvider items={items}>{children}</SearchProvider>;
}
