"use client";

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Menu } from "lucide-react";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useSearch } from "@/components/layout/search";
import { FOCUS_RING } from "@/components/ui/focus";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/**
 * The state of a drawer that a navigation closes: it is open only on the path it was opened on, and it forgets that path on
 * the first render at another one. A link in the drawer changes the path, so the same navigation closes it; and going back
 * to the page it was opened on does not open it again, because the shell stays mounted in the layout while the page changes.
 * The forgetting is state adjusted while rendering (React renders again at once, before anything is painted), not an effect.
 */
export function useRouteBoundOpen(pathname: string): [open: boolean, setOpen: (open: boolean) => void] {
  const [openAt, setOpenAt] = useState<string | null>(null);
  if (openAt !== null && openAt !== pathname) setOpenAt(null);
  return [openAt === pathname, (open) => setOpenAt(open ? pathname : null)];
}

/** Tailwind's `lg` breakpoint, from which the sidebar is on the page and the drawer is hidden. The app sets no override of it. */
const LG_UP = "(min-width: 64rem)";

/**
 * Calls `close` when the media query starts to match, and returns the function that stops listening. The drawer is hidden
 * from `lg` up while its dialog would stay open, with the page inert behind it and the focus held inside a hidden panel,
 * so a window that grows past `lg` (a tablet turned to landscape) closes it.
 */
export function closeWhenWide(mql: Pick<MediaQueryList, "matches" | "addEventListener" | "removeEventListener">, close: () => void): () => void {
  const onChange = () => {
    if (mql.matches) close();
  };
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

/**
 * The frame every shell page sits in (DESIGN.md, "The shell"): the sidebar on the left, then a column with the top bar, the
 * notice row and the one `main`. The window scrolls the page; the sidebar stays in view. The skip link comes first, so the
 * first thing the keyboard reaches is the way past the navigation. Below `lg` the sidebar leaves the page and opens in a
 * drawer from the menu button, the first thing in the top bar.
 *
 * - `sidebar`: the content of the `aside`, a `Sidebar`. The drawer holds the same node.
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
  const [open, setOpen] = useRouteBoundOpen(usePathname());
  // The effect that listens runs once; `setOpen` is a new function on every render, so it reaches the listener through a ref.
  const closeDrawer = useRef(setOpen);
  useEffect(() => {
    closeDrawer.current = setOpen;
  });
  useEffect(() => closeWhenWide(window.matchMedia(LG_UP), () => closeDrawer.current(false)), []);
  // A pick in the search closes the drawer, whichever page it goes to. A pick to a place on the page that is already open (a hash)
  // changes no path, so the path alone would leave the drawer open over the row the pick came for. The shell hears the pick from
  // the search's own context, so this holds however the search was opened (the field in the drawer, the top bar, Ctrl K).
  const { watchPick } = useSearch();
  useEffect(() => watchPick(() => closeDrawer.current(false)), [watchPick]);
  // A link to another page closes the drawer through the path, which changes. A link to the page that is already open changes
  // nothing, so a click on any link inside the content closes it here: one handler, which also covers a link added later.
  // A click that opens the link elsewhere (a modifier key held, a button other than the main one) leaves this page where it is, so it leaves the drawer open.
  const closeOnLink = (event: MouseEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as Element).closest("a[href]")) setOpen(false);
  };
  return (
    <>
      <a
        href="#main"
        className={cn("sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:px-3 focus:py-2 rounded-md bg-surface text-body", FOCUS_RING)}
      >
        {m.shell.skipToContent}
      </a>
      <div className="flex min-h-dvh bg-background">
        <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r bg-chrome lg:flex">{sidebar}</aside>
        <div className="flex min-w-0 flex-1 flex-col">
          {/* The bar is the column's full width, so its ground and its edge reach both sides; the row inside has the page's box. */}
          <header className="sticky top-0 z-30 h-14 shrink-0 border-b bg-chrome">
            <div className="mx-auto flex h-full w-full max-w-290 items-center gap-3 px-4 sm:px-8">
              <Sheet open={open} onOpenChange={setOpen}>
                <SheetTrigger asChild>
                  <Button variant="ghost" size="icon" className="lg:hidden" aria-label={m.shell.openMenu}>
                    <Menu aria-hidden />
                  </Button>
                </SheetTrigger>
                <SheetContent onClick={closeOnLink}>
                  <SheetTitle className="sr-only">{m.shell.navigation}</SheetTitle>
                  {sidebar}
                </SheetContent>
              </Sheet>
              {breadcrumb}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {/* Before the search: a page fills this region after it has mounted, and the search must not move when it does. */}
                <div data-slot="top-bar-actions" className="flex items-center gap-2 empty:hidden" />
                {search}
              </div>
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

/** Whether a scrolling box holds more than it shows. */
export function isOverflowing(box: Pick<HTMLElement, "scrollHeight" | "clientHeight">): boolean {
  return box.scrollHeight > box.clientHeight;
}

/** The part of `ResizeObserver` that `watchOverflow` uses. */
type SizeObserver = new (onResize: () => void) => Pick<ResizeObserver, "observe" | "disconnect">;

/**
 * Tells `onChange` whether the box overflows, now and each time the box or something it holds changes size (a longer list, a
 * shorter window), and returns the function that stops watching. The box's own children are watched because the box keeps its
 * size when its content grows: only the content changes.
 */
export function watchOverflow(box: HTMLElement, onChange: (overflowing: boolean) => void, Observer: SizeObserver = ResizeObserver): () => void {
  const check = () => onChange(isOverflowing(box));
  const observer = new Observer(check);
  observer.observe(box);
  for (const child of Array.from(box.children)) observer.observe(child);
  check();
  return () => observer.disconnect();
}

/**
 * What goes in the shell's `aside`: the switcher at the top, an optional search, the navigation that scrolls on its own when
 * it is taller than the room it has, and the footer, always in view at the bottom. The footer's top edge is painted only while
 * the navigation overflows: it tells the person there is more above it, and it is not there when the whole list fits.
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
  // The box is kept in state, not in a ref, so that watching starts once the element exists and ends with it.
  const [nav, setNav] = useState<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => (nav ? watchOverflow(nav, setOverflowing) : undefined), [nav]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="p-3">{switcher}</div>
      {search ? <div className="px-3 pb-2">{search}</div> : null}
      <div ref={setNav} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <div>{children}</div>
      </div>
      {/* The edge is always there and transparent while the list fits, so it does not move the footer when it shows. */}
      <div className={cn("border-t p-3", !overflowing && "border-transparent")}>{footer}</div>
    </div>
  );
}
