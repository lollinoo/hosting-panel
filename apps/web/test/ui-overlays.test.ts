// The parts that sit over the page or flag something on it (DESIGN.md, "Components"): the alert in the five tones, the
// dialog on a themed overlay, and the dropdown menu, which takes the same recipe as the select's.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
const SIZE_UTILITY = /(?<![\w-])text-(?:xs|sm|\[\d+px\])(?![\w-])/;

const UI_DIR = path.resolve(__dirname, "../src/components/ui");
const source = (file: string) => fs.readFileSync(path.join(UI_DIR, file), "utf-8");

/** A class attribute as React writes it into markup: `&`, `<`, `>` and quotes arrive as entities, so read them back. */
const unescape = (value: string) =>
  value.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

/** The classes of the first `<tag>` in the markup, as a list, so `toContain` matches whole classes and not pieces of one. */
function classesOf(markup: string, tag: string): string[] {
  const match = new RegExp(`<${tag}(?=[\\s>])[^>]*?\\sclass="([^"]*)"`).exec(markup);
  expect(match, `${tag} in ${markup}`).not.toBeNull();
  return unescape(match![1]!).split(/\s+/);
}

/** `createElement` for a part whose props this file does not want to spell out. */
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

const alertClasses = (variant?: string) => classesOf(renderToStaticMarkup(h(Alert, variant ? { variant } : null, "x")), "div");

/**
 * The source of one part, from its opening tag to the `{...props}` (or to `until`) that ends its attributes. A Radix menu or
 * dialog renders its parts only inside a browser, so their classes are read from the source, one part at a time.
 */
function part(src: string, marker: string, until = "{...props}"): string {
  // The marker is a whole name: `<DropdownMenuPrimitive.Item` is not found in `<DropdownMenuPrimitive.ItemIndicator`.
  const start = src.search(new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.])`));
  expect(start, marker).toBeGreaterThan(-1);
  const end = src.indexOf(until, start);
  expect(end, `${marker} ends at ${until}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("the alert", () => {
  it.each(["ok", "warn", "down", "idle"])("sits the %s tone on its ground, with a soft edge and the tone as its text", (tone) => {
    const list = alertClasses(tone);
    for (const token of [`bg-${tone}-bg`, `text-${tone}`, `border-${tone}/30`]) expect(list, token).toContain(token);
  });

  it.each([
    ["destructive", "down"],
    ["warning", "warn"],
    ["info", "idle"],
  ])("renders the legacy name %s exactly as the tone %s", (legacy, tone) => {
    expect(alertClasses(legacy)).toEqual(alertClasses(tone));
  });

  it("is a bordered surface in the default variant", () => {
    const list = alertClasses();
    for (const token of ["border-border", "bg-surface", "text-foreground"]) expect(list, token).toContain(token);
    expect(alertClasses("default")).toEqual(list);
  });

  it("is a bordered box at the large radius, set at the body size, with its icon in the colour of the text", () => {
    const list = alertClasses("down");
    for (const token of ["relative", "w-full", "rounded-lg", "border", "px-4", "py-3", "text-body", "[&>svg]:text-current"]) {
      expect(list, token).toContain(token);
    }
    expect(list.some((c) => SIZE_UTILITY.test(c))).toBe(false);
    expect(list.some((c) => SHADOW.test(c))).toBe(false);
    expect(list).not.toContain("[&>svg]:text-foreground");
  });

  it("names no shadcn destructive colour and no palette colour in any tone", () => {
    for (const variant of ["default", "ok", "warn", "down", "idle", "destructive", "warning", "info"]) {
      const classes = alertClasses(variant).join(" ");
      expect(classes, variant).not.toMatch(/(?<![\w-])(?:[\w[\]&>~+-]+:)*(?:bg|text|border)-(?:destructive|amber|blue)\b/);
      expect(classes, variant).not.toContain("dark:");
    }
  });

  it("has a title at weight 500 and a description at the body size", () => {
    expect(classesOf(renderToStaticMarkup(h(AlertTitle, null, "T")), "h5")).toContain("font-medium");
    expect(classesOf(renderToStaticMarkup(h(AlertDescription, null, "D")), "div")).toContain("text-body");
  });

  it("has a title that takes its size and line height from the alert, and no tight leading or tracking of its own", () => {
    const title = classesOf(renderToStaticMarkup(h(AlertTitle, null, "T")), "h5");
    expect(title).toContain("mb-1");
    expect(title.some((c) => c === "leading-none" || c.startsWith("tracking-"))).toBe(false);
    expect(title.some((c) => /^text-/.test(c))).toBe(false);
  });

  it("is written once per tone: the legacy names are the same strings, not copies", () => {
    const src = source("alert.tsx");
    for (const tone of ["ok", "warn", "down", "idle"]) {
      const needle = `border-${tone}/30 bg-${tone}-bg text-${tone}`;
      expect(src.split(needle).length - 1, needle).toBe(1);
    }
  });
});

describe("the dialog", () => {
  const src = source("dialog.tsx");

  it("lays a themed overlay behind it, never a black one", () => {
    const overlay = part(src, "<DialogPrimitive.Overlay");
    expect(overlay).toContain("bg-overlay");
    expect(overlay).not.toContain("bg-black");
  });

  it("is a bordered surface at the large radius, and one of the two kinds of thing that keep a shadow", () => {
    const content = part(src, "<DialogPrimitive.Content");
    for (const token of ["rounded-lg", "border", "bg-surface", "shadow-lg"]) expect(content, token).toContain(token);
    expect(content).not.toContain("sm:rounded-lg");
    expect(content).not.toContain("bg-popover");
  });

  it("has a close button with the click focus recipe, and without the outline turned off", () => {
    const close = part(src, "<DialogPrimitive.Close", "<X ");
    for (const token of ["rounded-md", "text-muted", "hover:text-foreground"]) expect(close, token).toContain(token);
    expect(close).toContain("${FOCUS_RING}");
    expect(close).not.toContain("outline-none");
    expect(close).not.toContain("focus:ring");
    expect(close).not.toContain("ring-offset");
    expect(close).not.toContain("opacity-70");
    expect(close).not.toContain("rounded-sm");
  });

  it("sets the title at the section size and the description at the body size in the muted colour", () => {
    expect(part(src, "<DialogPrimitive.Title")).toContain("text-section");
    const description = part(src, "<DialogPrimitive.Description");
    expect(description).toContain("text-body text-muted");
    expect(description).not.toContain("text-muted-foreground");
  });

  it("renders a title that keeps its weight when a caller sets the size", () => {
    // `cn` reads `text-lg` as a size, so it removes `text-section` and the weight that class carries. The explicit weight stays.
    const markup = renderToStaticMarkup(h(Dialog, { open: true }, h(DialogTitle, { className: "text-lg" }, "T")));
    const list = classesOf(markup, "h2");
    expect(list).toContain("text-lg");
    expect(list).not.toContain("text-section");
    expect(list).toContain("font-semibold");
    expect(classesOf(renderToStaticMarkup(h(Dialog, { open: true }, h(DialogTitle, null, "T"))), "h2")).toEqual(
      expect.arrayContaining(["text-section", "font-semibold"]),
    );
  });

  it("renders a description in the muted colour", () => {
    const list = classesOf(renderToStaticMarkup(h(Dialog, { open: true }, h(DialogDescription, null, "D"))), "p");
    expect(list).toContain("text-body");
    expect(list).toContain("text-muted");
  });

  it("names no black, no shadcn muted name and no text at text-sm or text-xs, and carries one shadow, in the content", () => {
    expect(src).not.toContain("bg-black");
    expect(src).not.toContain("text-muted-foreground");
    expect(src).not.toMatch(SIZE_UTILITY);
    expect(src.match(new RegExp(SHADOW.source, "g")) ?? []).toEqual(["shadow-lg"]);
  });
});

describe("the dropdown menu", () => {
  const src = source("dropdown-menu.tsx");

  it.each(["<DropdownMenuPrimitive.Content", "<DropdownMenuPrimitive.SubContent"])("has %s as the menu recipe: a bordered surface with a menu's shadow", (marker) => {
    const content = part(src, marker);
    expect(content).toContain("rounded-lg border bg-surface");
    expect(content).toContain("text-foreground");
    expect(content).toContain("shadow-md");
    expect(content).not.toContain("rounded-md border");
    expect(content).not.toContain("shadow-lg");
  });

  it.each([
    "<DropdownMenuPrimitive.Item",
    "<DropdownMenuPrimitive.CheckboxItem",
    "<DropdownMenuPrimitive.RadioItem",
    "<DropdownMenuPrimitive.SubTrigger",
  ])("has %s at rounded-md and the body size, with the focus look of a menu item", (marker) => {
    const item = part(src, marker);
    for (const token of ["rounded-md", "text-body", "focus:bg-hover", "outline-none"]) expect(item, token).toContain(token);
    expect(item).not.toContain("rounded-sm");
  });

  it("finds a part by its whole name: a marker that is only the start of another part's name finds nothing", () => {
    expect(() => part(src, "<DropdownMenuPrimitive.Sub")).toThrow();
    expect(() => part(src, "<DropdownMenuPrimitive.Radio")).toThrow();
    expect(part(src, "<DropdownMenuPrimitive.Item")).not.toContain("ItemIndicator");
    expect(part(src, "<DropdownMenuPrimitive.CheckboxItem")).toContain("CheckboxItem");
  });

  it("has a label at the label size with its weight beside it, and a separator on the soft border", () => {
    expect(part(src, "<DropdownMenuPrimitive.Label")).toContain("text-label font-medium text-muted-2");
    expect(part(src, "<DropdownMenuPrimitive.Separator")).toContain("bg-border-soft");
  });

  it("has a shortcut at the caption size in the quiet colour, without an opacity that would thin it below the contrast", () => {
    const shortcut = part(src, "DropdownMenuShortcut = (");
    expect(shortcut).toContain("text-caption");
    expect(shortcut).toContain("text-muted-2");
    expect(shortcut).not.toContain("opacity-60");
  });

  it("names no shadcn popover colour, no rounded-sm and no text at text-sm or text-xs", () => {
    expect(src).not.toContain("bg-popover");
    expect(src).not.toContain("text-popover-foreground");
    expect(src).not.toContain("rounded-sm");
    expect(src).not.toMatch(SIZE_UTILITY);
  });

  it("carries a shadow in the content and the sub-content only", () => {
    expect(src.match(new RegExp(SHADOW.source, "g")) ?? []).toEqual(["shadow-md", "shadow-md"]);
  });
});
