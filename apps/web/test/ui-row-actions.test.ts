// The actions of a table row (DESIGN.md, "Dropdown menu" and "Rows and alignment"): one three-dot menu per row, built on the
// dropdown menu, as tall as one line of the row, with the destructive item last. The test environment has no DOM, so the
// trigger is read from its markup and the items from the element they return. What the Radix menu does with a key (Enter,
// Space, the arrows, Escape) is Radix's own and is not repeated here. What this part adds is where focus goes when a dialog
// that an item opened closes; that handler is tested below, and the round trip with the real menu and dialog needs a browser.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, Fragment, type ComponentType, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Link from "next/link";
import { KeyRound, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FOCUS_RING } from "@/components/ui/focus";
import { RowActions, RowActionsItem, RowActionsSeparator, returnFocusToRowActions } from "@/components/ui/row-actions";
import { en } from "@/i18n/en";
import { callHooks, els, textOf } from "./hook-runtime";
import { attrOf, classesOf, openingTag } from "./markup-helpers";

const ROW_ACTIONS = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/row-actions.tsx"), "utf-8");
const TABLE = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/table.tsx"), "utf-8");
const GLOBALS = fs.readFileSync(path.resolve(__dirname, "../src/app/globals.css"), "utf-8");

/** `createElement` for a part whose props this file does not want to spell out. */
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

type El = ReactElement<Record<string, unknown>>;
const LABEL = "Actions for shop.example.com";
const item = (props: object = {}, text = "Reset password") => h(RowActionsItem, { icon: KeyRound, ...props }, text);
const destructive = (text = "Disable") => h(RowActionsItem, { icon: Trash2, tone: "destructive" }, text);
const rowActions = (...children: ReactNode[]) => h(RowActions, { label: LABEL }, ...children);

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;
/**
 * What an item hands to the menu item under it: the call is a plain function, so the element it returns can be read. The
 * item reads its row's trigger from a context, which `trigger` stands in for (null outside a row's menu).
 */
const itemIn = (trigger: unknown, props: object, text = "Reset password") => {
  const previous = internals.H;
  internals.H = { useContext: () => trigger };
  try {
    return RowActionsItem({ icon: KeyRound, children: text, ...props }) as El;
  } finally {
    internals.H = previous;
  }
};
const itemElement = (props: object, text = "Reset password") => itemIn(null, props, text);
const classOf = (el: El) => String(el.props.className ?? "").split(/\s+/);
/** The classes the menu item ends with, after `cn` has merged the item's own over the dropdown menu's base. */
const mergedClasses = (el: El) => {
  const render = (DropdownMenuItem as unknown as { render: (p: object, ref: null) => El }).render;
  return classOf(render({ ...el.props }, null));
};

describe("the trigger", () => {
  const markup = renderToStaticMarkup(rowActions(item()));

  it("is one button named by the label the caller builds, and says it opens a menu", () => {
    expect(markup.match(/<button/g)).toHaveLength(1);
    expect(attrOf(markup, "button", "aria-label")).toBe(LABEL);
    expect(attrOf(markup, "button", "aria-haspopup")).toBe("menu");
    expect(attrOf(markup, "button", "aria-expanded")).toBe("false");
    expect(attrOf(markup, "button", "type")).toBe("button");
  });

  it("holds the three dots at 16 px and hidden from a screen reader, so the label is the name", () => {
    expect(markup).toContain("lucide-ellipsis");
    expect(attrOf(markup, "svg", "aria-hidden")).toBe("true");
    expect(markup).not.toContain("Reset password");
    // The icon size comes from the button base (`[&_svg]:size-4`), so the trigger sets none of its own.
    expect(classesOf(markup, "button").filter((c) => c.startsWith("[&_svg]:size-"))).toEqual(["[&_svg]:size-4"]);
  });

  it("is a ghost button 28 px square with the button's focus ring and a hover ground", () => {
    const list = classesOf(markup, "button");
    for (const token of ["size-7", "text-text-2", "hover:bg-border", "hover:text-foreground", ...FOCUS_RING.split(" ")]) expect(list, token).toContain(token);
    // The icon size of the button is 34 px and is not wanted here: a menu button of 28 px is what fits a text line.
    expect(list).not.toContain("size-8.5");
    expect(list).not.toContain("border");
  });

  it("keeps its hover ground while its menu is open, so a person sees which row the menu belongs to", () => {
    const list = classesOf(markup, "button");
    expect(list).toContain("data-[state=open]:bg-border");
    expect(list).toContain("data-[state=open]:text-foreground");
  });

  it("hovers one step darker than the row it sits in: the row is bg-hover, so the trigger's own ground must be a different token", () => {
    // A table row hovers to `bg-hover` (DESIGN.md, "Table"); the ghost button's own hover is the same token, so inside a
    // hovered row the trigger would show no hover at all. `bg-border` is an existing token, so no token is added.
    const list = classesOf(markup, "button");
    expect(list).not.toContain("hover:bg-hover");
    expect(list).not.toContain("data-[state=open]:bg-hover");
    // The row's own hover is read from the table, so a change of either ground fails here.
    expect(TABLE).toMatch(/TableRow[\s\S]*?hover:bg-hover/);
  });

  it("adds no height to a row: 28 px less 4 px above and below is the 20 px line of a table's text", () => {
    const list = classesOf(markup, "button");
    expect(list).toContain("size-7");
    expect(list).toContain("-my-1");
    // The numbers are read, not copied: a change of the table's line or of the trigger fails here.
    const line = /--text-table--line-height:\s*([\d.]+)rem/.exec(GLOBALS);
    expect(line, "the table's line height").not.toBeNull();
    const REM_PER_STEP = 0.25; // Tailwind's spacing step.
    expect(7 * REM_PER_STEP - 2 * 1 * REM_PER_STEP).toBe(Number(line![1]));
    // The button sits in a block of its own, not in a line of text, so the line's strut and baseline cannot add to it.
    expect(openingTag(markup, "div")).toMatch(/^<div class="[^"]*\bflex\b/);
    expect(classesOf(markup, "div")).not.toContain("inline-flex");
  });

  it("sits at the end of its cell, or at the start when asked", () => {
    expect(classesOf(markup, "div")).toEqual(expect.arrayContaining(["flex", "items-center", "justify-end"]));
    const start = renderToStaticMarkup(h(RowActions, { label: LABEL, align: "start" }, item()));
    expect(classesOf(start, "div")).toContain("justify-start");
    expect(classesOf(start, "div")).not.toContain("justify-end");
  });
});

describe("an item", () => {
  it("is a menu item with its icon before its label, in the muted colour", () => {
    const el = itemElement({});
    expect(el.type).toBe(DropdownMenuItem);
    const [icon, label] = el.props.children as [El, string];
    expect(icon.type).toBe(KeyRound);
    expect(classOf(icon)).toContain("text-muted-2");
    expect(icon.props["aria-hidden"]).toBe(true);
    expect(label).toBe("Reset password");
    expect(textOf(el)).toBe("Reset password");
    // The size of the icon comes from the menu item (`[&>svg]:size-4`), so the icon is a direct child of the item.
    expect(classOf(el).join(" ")).not.toContain("size-");
  });

  it("hands its choice to the caller, which sets its own state; the menu closes after it", () => {
    const onSelect = vi.fn();
    const el = itemElement({ onSelect });
    (el.props.onSelect as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("cannot be chosen when it is disabled, and a disabled link is not a link", () => {
    const off = itemElement({ disabled: true, onSelect: vi.fn() });
    expect(off.props.disabled).toBe(true);
    const link = itemElement({ disabled: true, href: "/admin/sites" });
    expect(link.props.disabled).toBe(true);
    expect(link.props.asChild).toBeUndefined();
    expect(els(link).some((e) => e.type === Link)).toBe(false);
  });

  it("is a link when it has an href, which the menu item renders as its own element", () => {
    const el = itemElement({ href: "/admin/sites/site_1" }, "Open");
    expect(el.type).toBe(DropdownMenuItem);
    expect(el.props.asChild).toBe(true);
    const link = el.props.children as El;
    expect(link.type).toBe(Link);
    expect(link.props.href).toBe("/admin/sites/site_1");
    expect(textOf(link)).toBe("Open");
    // The icon is a direct child of the link, which carries the item's classes.
    expect((link.props.children as El[])[0]!.type).toBe(KeyRound);
  });

  it("takes its tone from the destructive tone: down text, the tinted down ground on focus, and the icon in the same colour", () => {
    const el = itemElement({ tone: "destructive", icon: Trash2 }, "Disable");
    const list = mergedClasses(el);
    for (const token of ["text-down", "focus:bg-down-bg", "focus:text-down", "text-body"]) expect(list, token).toContain(token);
    // The base's own focus colours give way: two text colours on focus would leave the item's tone to the cascade.
    expect(list).not.toContain("focus:text-foreground");
    expect(list).not.toContain("focus:bg-hover");
    const icon = (el.props.children as [El, string])[0];
    expect(classOf(icon)).not.toContain("text-muted-2");
  });

  it("keeps the default item on the neutral focus ground and names no raw colour in either tone", () => {
    const list = mergedClasses(itemElement({}));
    expect(list).toContain("focus:bg-hover");
    expect(list).not.toContain("text-down");
    expect(ROW_ACTIONS).not.toMatch(/(?<![\w-])(?:[\w:[\]&>-]+:)*(?:bg|text|border)-(?:red|rose|amber|blue|gray|slate|destructive)\b/);
    expect(ROW_ACTIONS).not.toContain("dark:");
  });
});

describe("the order rule: destructive items come last, after a separator", () => {
  const render = (...children: ReactNode[]) => renderToStaticMarkup(rowActions(...children));
  const sep = h(RowActionsSeparator, null);

  it("accepts the items, then a separator, then the destructive ones", () => {
    expect(() => render(item(), item({}, "Reset two-factor"), sep, destructive())).not.toThrow();
  });

  it("accepts a menu of default items only, and a menu of destructive items only", () => {
    expect(() => render(item())).not.toThrow();
    expect(() => render(destructive())).not.toThrow();
    expect(() => render(destructive(), destructive("Delete"))).not.toThrow();
  });

  it("accepts a condition that leaves an item out, and a fragment of items", () => {
    expect(() => render(false, item(), null, sep, destructive())).not.toThrow();
    expect(() => render(h(Fragment, null, item(), sep), h(Fragment, null, destructive()))).not.toThrow();
  });

  it("refuses a destructive item with a default item after it", () => {
    expect(() => render(destructive(), sep, item())).toThrow(/destructive/);
    expect(() => render(item(), sep, destructive(), item({}, "Reset two-factor"))).toThrow(/destructive/);
  });

  it("refuses a destructive item that follows a default item without a separator between them", () => {
    expect(() => render(item(), destructive())).toThrow(/RowActionsSeparator/);
  });

  it("also reads the items of a fragment, so a fragment cannot hide a wrong order", () => {
    expect(() => render(h(Fragment, null, destructive(), item()))).toThrow(/destructive/);
  });
});

describe("the menu and the dialog an item opens", () => {
  /** The tree of a row's menu, as the page would hand it to React before any event. */
  const tree = () => callHooks(RowActions as (p: { label: string; children: ReactNode }) => ReactNode, { label: LABEL, children: item() }, en).tree;
  const find = (type: unknown) => els(tree()).find((e) => e.type === type)!;

  it("builds the menu on the dropdown menu parts, and does not restyle them", () => {
    for (const part of [DropdownMenu, DropdownMenuTrigger, DropdownMenuContent]) expect(find(part), String(part)).toBeDefined();
    expect(ROW_ACTIONS).toContain('from "@/components/ui/dropdown-menu"');
    expect(ROW_ACTIONS).toContain("DropdownMenuSeparator");
    expect(ROW_ACTIONS).not.toMatch(/(?<![\w-])(?:rounded|shadow|bg-surface|min-w)-/);
    expect(find(DropdownMenuTrigger).props.asChild).toBe(true);
    expect(find(DropdownMenuContent).props.align).toBe("end");
    expect(RowActionsSeparator().type).toBe(DropdownMenuSeparator);
  });

  /**
   * A row as the page renders it: a stand-in for its trigger in the ref the button carries, the opening and the closing of its
   * menu, and a way to choose an item of it. The ref is the one the menu hands its items through the context.
   */
  function row() {
    const tree = callHooks(RowActions as (p: { label: string; children: ReactNode }) => ReactNode, { label: LABEL, children: item() }, en).tree;
    const focus = vi.fn();
    const trigger = { isConnected: true, focus };
    const button = els(tree).find((e) => e.type === Button)!;
    (button.props.ref as { current: unknown }).current = trigger;
    // The context provider is the one element of the row with a `value`: what it holds is what every item of the menu reads.
    const ref = els(tree).find((e) => "value" in e.props)!.props.value;
    return {
      focus,
      ref,
      button,
      open: (open: boolean) => (els(tree).find((e) => e.type === DropdownMenu)!.props.onOpenChange as ((open: boolean) => void) | undefined)?.(open),
      /** The person chooses an item of this row's menu. */
      choose: (props: object = {}) => (itemIn(ref, { onSelect: () => {}, ...props }).props.onSelect as (() => void) | undefined)?.(),
      gone: () => (trigger.isConnected = false),
    };
  }
  const closing = () => ({ preventDefault: vi.fn() });
  const close = () => {
    const event = closing();
    returnFocusToRowActions(event as unknown as Event);
    return event;
  };
  // The reference is module-level, so a test that leaves one set would hand it to the next: each starts and ends clear.
  beforeEach(() => void close());
  afterEach(() => void close());

  it("hands its items its trigger through a context, so an item knows which row it is in", () => {
    const a = row();
    expect(a.ref).toBe(a.button.props.ref);
    expect((a.ref as { current: unknown }).current).toBeDefined();
  });

  it("records the trigger when an item is chosen, and the dialog's close returns focus to that trigger", () => {
    const [a, b] = [row(), row()];
    a.choose();
    const event = closing();
    returnFocusToRowActions(event as unknown as Event);
    // The dialog is controlled and has no trigger of its own, so Radix would focus nothing: this decides where focus goes.
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(a.focus).toHaveBeenCalledTimes(1);
    expect(b.focus).not.toHaveBeenCalled();
  });

  it("records the row of the last choice, so two tables on a page return to the row the person used", () => {
    const [a, b] = [row(), row()];
    a.choose();
    b.choose();
    close();
    expect(b.focus).toHaveBeenCalledTimes(1);
    expect(a.focus).not.toHaveBeenCalled();
  });

  it("records the trigger just before the caller's onSelect runs, so a handler that closes a dialog at once finds it", () => {
    const a = row();
    let seen = 0;
    a.choose({ onSelect: () => (seen = close().preventDefault.mock.calls.length) });
    expect(seen).toBe(1);
    expect(a.focus).toHaveBeenCalledTimes(1);
  });

  it("leaves nothing recorded when a menu is opened and dismissed without a choice, so Radix returns focus on its own", () => {
    const a = row();
    a.open(true);
    a.open(false);
    const event = close();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(a.focus).not.toHaveBeenCalled();
  });

  it("does not record a choice that is a link, or an item with no handler: nothing opens a dialog from them", () => {
    const a = row();
    a.choose({ href: "/admin/sites/site_1", onSelect: vi.fn() });
    a.choose({ onSelect: undefined });
    const event = close();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(a.focus).not.toHaveBeenCalled();
  });

  it("clears the record when it returns focus and no other dialog is open, and does not prevent the default when none is set", () => {
    const a = row();
    a.choose();
    close();
    expect(a.focus).toHaveBeenCalledTimes(1);
    // Another dialog that closes now, such as one a header button opened, gets Radix's own return to its trigger.
    const event = close();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(a.focus).toHaveBeenCalledTimes(1);
  });

  it("leaves focus to Radix when the row is gone, such as a row the action removed, and still clears the record", () => {
    const a = row();
    a.choose();
    a.gone();
    const event = close();
    expect(a.focus).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    // The record is cleared, not kept for a later dialog.
    a.choose();
    expect(close().preventDefault).not.toHaveBeenCalled();
  });

  it("does not record when the item is outside a row's menu, so a stray item cannot send focus anywhere", () => {
    const [handler] = [itemIn(null, { onSelect: () => {} }).props.onSelect as () => void];
    handler();
    expect(close().preventDefault).not.toHaveBeenCalled();
  });

  describe("an item that acts at once leaves no record", () => {
    // The check runs two animation frames after the choice. The test has neither a DOM nor frames, so both are stand-ins:
    // `flush` runs the callbacks queued so far, and one it queues while running waits for the next `flush`.
    const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';
    let queue: Array<() => void> = [];
    let dialogOpen = false;
    // The one dialog that is open holds no trigger of a row (it is the dialog an item opened).
    const querySelectorAll = vi.fn((selector: string) => (dialogOpen && selector === OPEN_DIALOG ? [{ contains: () => false }] : []));
    const flush = () => queue.splice(0).forEach((frame) => frame());
    beforeEach(() => {
      queue = [];
      dialogOpen = false;
      querySelectorAll.mockClear();
      vi.stubGlobal("requestAnimationFrame", (frame: () => void) => queue.push(frame));
      vi.stubGlobal("document", { querySelectorAll });
    });
    afterEach(() => void vi.unstubAllGlobals());

    it("clears its record two frames after the choice when no dialog is open, so a later dialog of another trigger is left to Radix", () => {
      const a = row();
      a.choose();
      flush();
      flush();
      expect(querySelectorAll).toHaveBeenCalledWith(OPEN_DIALOG);
      expect(close().preventDefault).not.toHaveBeenCalled();
      expect(a.focus).not.toHaveBeenCalled();
    });

    it("waits for the second frame: after the first the record is still there, for a dialog that is about to mount", () => {
      const a = row();
      a.choose();
      flush();
      expect(querySelectorAll).not.toHaveBeenCalled();
      expect(close().preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).toHaveBeenCalledTimes(1);
    });

    it("keeps its record when its item opened a dialog, until the handler uses and clears it", () => {
      const a = row();
      a.choose({ onSelect: () => (dialogOpen = true) });
      flush();
      flush();
      expect(querySelectorAll).toHaveBeenCalledWith(OPEN_DIALOG);
      // The person closes it: it is `data-state="closed"` by the time its close handler runs, so none is open.
      dialogOpen = false;
      expect(close().preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).toHaveBeenCalledTimes(1);
      expect(close().preventDefault).not.toHaveBeenCalled();
    });

    it("does not clear a record that another row made after it: the check is for the trigger it was made for", () => {
      const [a, b] = [row(), row()];
      a.choose();
      flush();
      b.choose();
      // Now a's second frame runs while b's record is the current one, and b's own check has only begun.
      flush();
      expect(close().preventDefault).toHaveBeenCalledTimes(1);
      expect(b.focus).toHaveBeenCalledTimes(1);
      expect(a.focus).not.toHaveBeenCalled();
    });

    it("checks nothing for an item that records nothing: a link, or an item with no handler", () => {
      const a = row();
      a.choose({ href: "/admin/sites/site_1", onSelect: vi.fn() });
      a.choose({ onSelect: undefined });
      expect(queue).toHaveLength(0);
    });
  });

  describe("a dialog that closes while another is open", () => {
    // The dialog that is closing is `data-state="closed"` when its handler runs, so `dialogOpen` is about the other one.
    const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';
    let dialogOpen = false;
    beforeEach(() => {
      dialogOpen = false;
      vi.stubGlobal("document", { querySelectorAll: (selector: string) => (dialogOpen && selector === OPEN_DIALOG ? [{ contains: () => false }] : []) });
    });
    afterEach(() => void vi.unstubAllGlobals());

    it("stops Radix's return and keeps the record, so a confirmation that is followed by a temporary password does not use it up", () => {
      const a = row();
      a.choose();
      // The confirmation closes while the temporary password has opened: its trap holds focus, and the dots wait.
      dialogOpen = true;
      const first = close();
      expect(first.preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).not.toHaveBeenCalled();
      // The temporary password closes and nothing else is open: focus goes to the row's dots, once.
      dialogOpen = false;
      const second = close();
      expect(second.preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).toHaveBeenCalledTimes(1);
      expect(close().preventDefault).not.toHaveBeenCalled();
      expect(a.focus).toHaveBeenCalledTimes(1);
    });

    it("keeps the record through a longer chain and returns on the last close only", () => {
      const a = row();
      a.choose();
      dialogOpen = true;
      close();
      close();
      expect(a.focus).not.toHaveBeenCalled();
      dialogOpen = false;
      close();
      expect(a.focus).toHaveBeenCalledTimes(1);
    });

    it("leaves a close with no record to Radix even while another dialog is open", () => {
      dialogOpen = true;
      expect(close().preventDefault).not.toHaveBeenCalled();
    });

    it("clears the record of a row that is gone, whether or not another dialog is open", () => {
      const a = row();
      a.choose();
      a.gone();
      dialogOpen = true;
      const event = close();
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(a.focus).not.toHaveBeenCalled();
      // Nothing is kept for a later dialog.
      dialogOpen = false;
      expect(close().preventDefault).not.toHaveBeenCalled();
    });
  });

  describe("a row inside a dialog", () => {
    // The dialog that holds the row's trigger is open the whole time, and it is not the one an item opens: it must not count.
    const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';
    let queue: Array<() => void> = [];
    let secondOpen = false;
    const flush = () => queue.splice(0).forEach((frame) => frame());
    /** The row, with the dialog that holds its trigger open around it. */
    function rowInDialog() {
      const a = row();
      const trigger = (a.ref as { current: unknown }).current;
      const holder = { contains: (node: unknown) => node === trigger };
      const second = { contains: () => false };
      vi.stubGlobal("document", {
        querySelectorAll: (selector: string) => (selector === OPEN_DIALOG ? (secondOpen ? [holder, second] : [holder]) : []),
      });
      return a;
    }
    beforeEach(() => {
      queue = [];
      secondOpen = false;
      vi.stubGlobal("requestAnimationFrame", (frame: () => void) => queue.push(frame));
    });
    afterEach(() => void vi.unstubAllGlobals());

    it("returns focus to the trigger when the second dialog that an item opened closes, and clears the record", () => {
      const a = rowInDialog();
      a.choose({ onSelect: () => (secondOpen = true) });
      flush();
      flush();
      // The second dialog closes: the dialog that holds the row is still open, and it is not another one.
      secondOpen = false;
      const event = close();
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).toHaveBeenCalledTimes(1);
      expect(close().preventDefault).not.toHaveBeenCalled();
    });

    it("keeps the record while the second dialog is still open when another one closes, as a chain does", () => {
      const a = rowInDialog();
      a.choose({ onSelect: () => (secondOpen = true) });
      flush();
      flush();
      expect(close().preventDefault).toHaveBeenCalledTimes(1);
      expect(a.focus).not.toHaveBeenCalled();
      secondOpen = false;
      close();
      expect(a.focus).toHaveBeenCalledTimes(1);
    });

    it("clears the record of an item that acts at once, which the dialog that holds the row does not keep alive", () => {
      const a = rowInDialog();
      a.choose();
      flush();
      flush();
      expect(close().preventDefault).not.toHaveBeenCalled();
      expect(a.focus).not.toHaveBeenCalled();
    });
  });
});
