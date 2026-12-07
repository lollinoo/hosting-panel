import * as React from "react";
import Link from "next/link";
import { Tabs as TabsPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/ui/focus";

/** The strip the tabs sit on. `LinkTabs` draws the same one, so a row of tabs that are pages looks like one that is not. */
const tabsListClass = "inline-flex h-9 max-w-full items-center justify-start overflow-x-auto rounded-lg bg-background p-1 text-muted";

/** One tab: a chip with a transparent edge, which takes the surface and the control border when it is the active one. */
const tabsTriggerClass = `inline-flex items-center justify-center whitespace-nowrap rounded-md border border-transparent px-3 py-0.5 text-body font-medium text-muted transition-colors hover:text-foreground ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-surface data-[state=active]:border-control-border data-[state=active]:text-foreground`;

const Tabs = TabsPrimitive.Root;

const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List ref={ref} className={cn(tabsListClass, className)} {...props} />
));
TabsList.displayName = TabsPrimitive.List.displayName;

const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger ref={ref} className={cn(tabsTriggerClass, className)} {...props} />
));
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(`mt-3 ${FOCUS_RING}`, className)}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

/** The active look of a link tab: the trigger's own, read from `aria-current` instead of Radix's state. */
const LINK_TAB_CURRENT =
  "aria-[current=page]:bg-surface aria-[current=page]:border-control-border aria-[current=page]:text-foreground";

export interface LinkTabsProps {
  /** The name of the navigation, for people who hear the page: "Backup sections". */
  label: string;
  items: { href: string; label: string; current: boolean }[];
  className?: string;
}

/**
 * Tabs that are pages of one thing, each with a URL of its own (the page loads again when one is picked). They look
 * exactly like `Tabs`; the one the person is on carries `aria-current="page"`. Places of the panel stay in the sidebar.
 */
function LinkTabs({ label, items, className }: LinkTabsProps) {
  return (
    <nav aria-label={label} className={cn(tabsListClass, className)}>
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={item.current ? "page" : undefined}
          className={cn(tabsTriggerClass, LINK_TAB_CURRENT)}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, LinkTabs, tabsListClass, tabsTriggerClass };
