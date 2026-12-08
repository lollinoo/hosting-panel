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

/** The row's trigger, which the menu hands to its items so that an item knows which row it is in. */
const TriggerContext = React.createContext<React.RefObject<HTMLElement | null> | null>(null);

/**
 * The trigger of the row whose item was chosen last. A dialog that an item opens is controlled by the caller, so it has no
 * trigger of its own and Radix has nowhere to send focus when it closes: `returnFocusToRowActions` sends it here. It is set
 * when an item is chosen, not when a menu opens, so a menu that was opened and dismissed leaves nothing behind, and it is
 * cleared by the first close that reads it. An item that opens no dialog (an "Enable" that sends its request) would leave it
 * behind, so `forgetIfNoDialog` clears it a moment after the choice.
 */
let opener: HTMLElement | null = null;

/** An open dialog of Radix, whichever of its two roles it has (a confirmation is an alert dialog). */
const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

/**
 * Whether a dialog other than the one that holds `trigger` is open now. A `RowActions` inside a dialog has that dialog open
 * all the time, and it is not the one an item of the row opened, so it is not counted. Always false without a document (on the
 * server).
 */
function otherDialogIsOpen(trigger: HTMLElement) {
  if (typeof document === "undefined") return false;
  return Array.from(document.querySelectorAll(OPEN_DIALOG)).some((dialog) => !dialog.contains(trigger));
}

/**
 * Clears the record of `trigger` two animation frames after its item ran, unless another dialog is open by then: the first frame
 * lets React commit what the handler set, the second lets Radix mount the dialog, so a dialog that the item opened is found
 * and keeps the record until `returnFocusToRowActions` uses it. It clears only a record that is still `trigger`'s, so a row
 * chosen in the meantime keeps its own. Without frames or a document (on the server) there is nothing to wait for.
 */
function forgetIfNoDialog(trigger: HTMLElement) {
  if (typeof requestAnimationFrame !== "function" || typeof document === "undefined") return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (opener === trigger && !otherDialogIsOpen(trigger)) opener = null;
    }),
  );
}

/**
 * For the `onCloseAutoFocus` of a `DialogContent` that an item of `RowActions` opens: focus goes back to the three dots of
 * the row whose item was chosen. It acts only when an item was chosen and the row is still there; otherwise it does nothing,
 * so Radix's own return runs (to the `DialogTrigger` of a dialog that a header button opened, for one). That is what makes it
 * safe on a dialog that other triggers also open, including when a row's item that acts at once was chosen before: it does not
 * leave a record (`forgetIfNoDialog`).
 *
 * A dialog that closes while another is already open (a confirmation that is followed by a temporary password) stops Radix's
 * return and keeps the record: the open dialog's trap holds focus, and the record is for the close of the last one. The one
 * that closing leaves open is `data-state="open"`; the one that is closing is already `closed`. The dialog that holds the
 * trigger (a row in a dialog) does not count as one that is open: the close of a second dialog still returns to the dots.
 */
export function returnFocusToRowActions(event: Event) {
  const trigger = opener;
  if (!trigger?.isConnected) {
    opener = null;
    return;
  }
  event.preventDefault();
  if (otherDialogIsOpen(trigger)) return;
  opener = null;
  trigger.focus();
}

/** Clears the record of the row whose item was chosen last, for a dialog whose close does not send focus back to it (a deletion). */
export function forgetRowActionsOpener() {
  opener = null;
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
  /** The id of the visible text that says why the item is off, so a screen reader reads it with the item. */
  "aria-describedby"?: string;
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
      <TriggerContext.Provider value={triggerRef}>
        <DropdownMenu>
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
      </TriggerContext.Provider>
    </div>
  );
}

/**
 * One action. A destructive one is `text-down` with the tinted down ground on focus, and its icon takes the text colour;
 * the other icons are muted. Only the item's own classes are set here: the menu's look is the dropdown menu's.
 */
export function RowActionsItem({ icon: Icon, children, onSelect, href, disabled, tone = "default", "aria-describedby": describedBy }: RowActionsItemProps) {
  const trigger = React.useContext(TriggerContext);
  // Recorded just before the caller's handler runs, so a dialog that closes at once still finds its row, and checked two
  // frames later, so an item that opened none leaves nothing. A link and an item with no handler open no dialog, so they
  // record nothing.
  const choose = onSelect
    ? () => {
        const row = trigger?.current ?? null;
        opener = row;
        onSelect();
        if (row) forgetIfNoDialog(row);
      }
    : undefined;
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
    <DropdownMenuItem disabled={disabled} onSelect={choose} className={className} aria-describedby={describedBy}>
      {icon}
      {children}
    </DropdownMenuItem>
  );
}

export function RowActionsSeparator() {
  return <DropdownMenuSeparator />;
}
