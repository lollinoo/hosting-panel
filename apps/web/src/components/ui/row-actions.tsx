"use client";

import * as React from "react";
import Link from "next/link";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

/**
 * The trigger of the menu that opened last. A dialog that an item opens is controlled by the caller, so it has no trigger
 * of its own and Radix has nowhere to send focus when it closes: `returnFocusToRowActions` sends it here. It is set when a
 * menu opens, which is before any item is chosen, and one menu is open at a time, so it is always the row the person is on.
 */
let opener: HTMLElement | null = null;

/**
 * For the `onCloseAutoFocus` of a `DialogContent` that an item of `RowActions` opens: focus goes back to that row's three
 * dots. It takes the event so that Radix does not send focus to the page's body, and does nothing when the row is gone
 * (an action that removed it).
 */
export function returnFocusToRowActions(event: Event) {
  event.preventDefault();
  if (opener?.isConnected) opener.focus();
}

export interface RowActionsProps {
  /** The accessible name of the three dots, built by the caller: "Actions for shop.example.com". */
  label: string;
  /** `RowActionsItem` and `RowActionsSeparator`. */
  children: React.ReactNode;
  /** The side of the trigger the menu lines up with, and the side of its cell the trigger sits on. */
  align?: "start" | "end";
}

export interface RowActionsItemProps {
  icon: LucideIcon;
  /** The label. */
  children: React.ReactNode;
  /** A choice that needs confirmation sets the caller's state here; the dialog lives outside the menu. */
  onSelect?: () => void;
  /** A page to go to: the item is a link. */
  href?: string;
  disabled?: boolean;
  tone?: "default" | "destructive";
}

type Kind = "item" | "destructive" | "separator";

function kindOf(element: React.ReactElement): Kind | null {
  if (element.type === RowActionsSeparator) return "separator";
  if (element.type === RowActionsItem) return (element.props as RowActionsItemProps).tone === "destructive" ? "destructive" : "item";
  return null;
}

/** The elements of the children with the fragments opened and the conditions that left nothing dropped. */
function flatten(children: React.ReactNode): React.ReactElement[] {
  return React.Children.toArray(children).flatMap((child) =>
    !React.isValidElement(child) ? [] : child.type === React.Fragment ? flatten((child.props as { children?: React.ReactNode }).children) : [child],
  );
}

/** The order rule of DESIGN.md: destructive items come last, after a separator. Checked outside production only. */
function checkOrder(children: React.ReactNode) {
  if (process.env.NODE_ENV === "production") return;
  let previous: Kind | null = null;
  let destructiveSeen = false;
  for (const element of flatten(children)) {
    const kind = kindOf(element);
    if (kind === null) continue;
    if (kind === "item" && destructiveSeen) throw new Error("RowActions: destructive items come last, so no item may follow one");
    if (kind === "destructive") {
      if (previous === "item") throw new Error("RowActions: put a RowActionsSeparator between the items and the destructive ones");
      destructiveSeen = true;
    }
    previous = kind;
  }
}

/**
 * The actions of a table row: one three-dot button that opens a menu. The button is 28 px and takes 4 px back above and
 * below, so with the 20 px line of a table's text it adds no height: a row with the menu is as tall as a row without one.
 * It sits in a block of its own because in a line of text the strut and the baseline would add to that.
 */
export function RowActions({ label, children, align = "end" }: RowActionsProps) {
  checkOrder(children);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  return (
    <div className={cn("flex items-center", align === "end" ? "justify-end" : "justify-start")}>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) opener = triggerRef.current;
        }}
      >
        <DropdownMenuTrigger asChild>
          {/* The row hovers to bg-hover, which is the ghost button's own hover, so the trigger takes the next step: bg-border. */}
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon"
            aria-label={label}
            className="-my-1 size-7 hover:bg-border data-[state=open]:bg-border data-[state=open]:text-foreground"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={align}>{children}</DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * One action. A destructive one is `text-down` with the tinted down ground on focus, and its icon takes the text colour;
 * the other icons are muted. Only the item's own classes are set here: the menu's look is the dropdown menu's.
 */
export function RowActionsItem({ icon: Icon, children, onSelect, href, disabled, tone = "default" }: RowActionsItemProps) {
  const className = tone === "destructive" ? "text-down focus:bg-down-bg focus:text-down" : undefined;
  const icon = <Icon aria-hidden className={tone === "destructive" ? undefined : "text-muted-2"} />;
  // A disabled link would still navigate on a click that reaches it, so a disabled item is never one.
  if (href && !disabled) {
    return (
      <DropdownMenuItem asChild className={className} onSelect={onSelect}>
        <Link href={href}>
          {icon}
          {children}
        </Link>
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuItem disabled={disabled} onSelect={onSelect} className={className}>
      {icon}
      {children}
    </DropdownMenuItem>
  );
}

export function RowActionsSeparator() {
  return <DropdownMenuSeparator />;
}
