"use client";

import type { ReactNode } from "react";
import { FOCUS_RING } from "@/components/ui/focus";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/**
 * The frame every shell page sits in (DESIGN.md, "The shell"): the sidebar on the left, then a column with the top bar, the
 * notice row and the one `main`. The window scrolls the page; the sidebar stays in view. The skip link comes first, so the
 * first thing the keyboard reaches is the way past the navigation.
 *
 * - `sidebar`: the content of the `aside`, a `Sidebar`.
 * - `breadcrumb`: the path to the page, on the left of the top bar.
 * - `search`: the search trigger, on the right of the top bar and before the actions.
 * - `notice`: a row between the top bar and the page, such as the support visit's banner. It is not inside the `main`.
 */
export function AppShell({
  sidebar,
  breadcrumb,
  search,
  notice,
  children,
}: {
  sidebar: ReactNode;
  breadcrumb: ReactNode;
  search?: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
}) {
  const m = useMessages();
  return (
    <>
      <a
        href="#main"
        className={cn("sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 rounded-md bg-surface px-3 py-2 text-body", FOCUS_RING)}
      >
        {m.shell.skipToContent}
      </a>
      <div className="flex min-h-dvh bg-background">
        <aside className="sticky top-0 flex h-dvh w-60 shrink-0 flex-col border-r bg-chrome">{sidebar}</aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-chrome px-4 lg:px-8">
            {breadcrumb}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {search}
              <div data-slot="top-bar-actions" className="flex items-center gap-2" />
            </div>
          </header>
          {notice}
          <main id="main" tabIndex={-1} className="mx-auto w-full max-w-290 flex-1 px-4 pt-7 pb-10 outline-hidden sm:px-8">
            {children}
          </main>
        </div>
      </div>
    </>
  );
}

/**
 * What goes in the shell's `aside`: the switcher at the top, an optional search, the navigation that scrolls on its own when
 * it is taller than the room it has, and the footer, always in view at the bottom.
 */
export function Sidebar({
  switcher,
  search,
  footer,
  children,
}: {
  switcher: ReactNode;
  search?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="p-3">{switcher}</div>
      {search ? <div className="px-3 pb-2">{search}</div> : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">{children}</div>
      <div className="border-t p-3">{footer}</div>
    </div>
  );
}
