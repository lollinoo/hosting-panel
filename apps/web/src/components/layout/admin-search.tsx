"use client";

import { useCallback, useMemo, type ReactNode } from "react";
import { useMessages } from "@/i18n/provider";
import { SearchProvider } from "./search";
import { adminPageItems, loadAdminRecords, type SearchRecords } from "./search-index";
import { adminNavGroups } from "./sidebar-nav";

const NO_STACKS: SearchRecords = { items: [], failed: true };

/**
 * The administrator's search: the pages of the sidebar at once, and the applications, customers and people at the first
 * open. The applications of the customers were read by the layout, on the server, and arrive as a promise that nothing
 * waits for until the search is opened; the sites, the customers and the people are read from the panel's own routes
 * then. A refresh of the layout hands over a new promise, which is a new `loadRecords`, so the next open reads it all anew.
 */
export function AdminSearchProvider({
  applicationTemplatesAvailable,
  appStacks,
  children,
}: {
  applicationTemplatesAvailable: boolean;
  appStacks: Promise<SearchRecords>;
  children: ReactNode;
}) {
  const m = useMessages();
  const items = useMemo(() => adminPageItems(m, adminNavGroups(applicationTemplatesAvailable)), [m, applicationTemplatesAvailable]);
  const loadRecords = useCallback(async (): Promise<SearchRecords> => {
    // `appStacks` crossed from the server layout: in the browser it is React's own chunk, not a native promise, and its
    // `then` returns nothing, so no method of it is called here. A native promise adopts it and the rest is ordinary.
    const [stacks, lists] = await Promise.all([Promise.resolve(appStacks).catch(() => NO_STACKS), loadAdminRecords()]);
    // Only the lists are read again at a later open. The stacks are the layout's: a failed read stands until the layout
    // renders anew and hands over another promise, which is another `loadRecords`.
    return { items: [...stacks.items, ...lists.items], failed: stacks.failed || lists.failed, retry: lists.failed };
  }, [appStacks]);
  return (
    <SearchProvider items={items} loadRecords={loadRecords}>
      {children}
    </SearchProvider>
  );
}
