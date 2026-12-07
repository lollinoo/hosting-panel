// The surfaces of the redesign (DESIGN.md, "Components"): a card and a table that sit on borders and the type scale, a tab
// strip whose active tab is a bordered chip, a separator, and a progress bar in the `busy` tone.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { FOCUS_RING } from "@/components/ui/focus";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Table, TableBody, TableCaption, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { classesOf, unescape } from "./markup-helpers";

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;
const SIZE_UTILITY = /(?<![\w-])text-(?:xs|sm|\[\d+px\])(?![\w-])/;

const UI_DIR = path.resolve(__dirname, "../src/components/ui");
const source = (file: string) => fs.readFileSync(path.join(UI_DIR, file), "utf-8");

/** The classes of the element whose opening tag holds `needle` (a role, for the parts Radix gives no tag of their own). */
function classesWith(markup: string, needle: string): string[] {
  const tag = [...markup.matchAll(/<[a-z]+[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(needle));
  expect(tag, `${needle} in ${markup}`).toBeDefined();
  return classesOf(tag!, tag!.slice(1).split(/[\s>]/)[0]!);
}

/** `createElement` for a part whose props this file does not want to spell out (a Radix part wants a `value`, a table part wants none). */
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

describe("the card sits on a border, with no shadow", () => {
  const card = renderToStaticMarkup(h(Card, null, "x"));

  it("is a bordered surface at the large radius", () => {
    const list = classesOf(card, "div");
    for (const token of ["rounded-lg", "border", "bg-surface", "text-foreground"]) expect(list, token).toContain(token);
    expect(list).not.toContain("rounded-xl");
    expect(list.some((c) => SHADOW.test(c))).toBe(false);
  });

  it("does not name a shadcn card colour", () => {
    const list = classesOf(card, "div");
    expect(list).not.toContain("bg-card");
    expect(list).not.toContain("text-card-foreground");
  });

  it("pads the header, content and footer with p-5, and lets the content and footer start flush under the header", () => {
    expect(classesOf(renderToStaticMarkup(h(CardHeader, null)), "div")).toContain("p-5");
    const content = classesOf(renderToStaticMarkup(h(CardContent, null)), "div");
    expect(content).toContain("p-5");
    expect(content).toContain("pt-0");
    const footer = classesOf(renderToStaticMarkup(h(CardFooter, null)), "div");
    expect(footer).toContain("p-5");
    expect(footer).toContain("pt-0");
    expect(footer).toContain("flex");
    for (const list of [content, footer, classesOf(renderToStaticMarkup(h(CardHeader, null)), "div")]) expect(list).not.toContain("p-6");
  });

  it("sets the title at the section size with an explicit weight, and the description at the caption size in the muted colour", () => {
    const title = classesOf(renderToStaticMarkup(h(CardTitle, null, "T")), "h3");
    expect(title).toContain("text-section");
    expect(title).toContain("text-foreground");
    expect(title).toContain("font-semibold");
    expect(title).not.toContain("leading-none");
    const description = classesOf(renderToStaticMarkup(h(CardDescription, null, "D")), "p");
    expect(description).toContain("text-caption");
    expect(description).toContain("text-muted");
    expect(description).not.toContain("text-sm");
    expect(description).not.toContain("text-muted-foreground");
  });

  it("lets a caller's own text colour win over the title's", () => {
    const list = classesOf(renderToStaticMarkup(h(CardTitle, { className: "text-down" }, "T")), "h3");
    expect(list).toContain("text-down");
    expect(list).not.toContain("text-foreground");
    expect(list).toContain("text-section");
  });

  it("gives its look to the one child it is asked to wrap, so a page's card can title the page with an h1", () => {
    const markup = renderToStaticMarkup(h(CardTitle, { asChild: true, className: "text-down" }, h("h1", { id: "t" }, "T")));
    expect(markup).toMatch(/^<h1 /);
    expect(markup).not.toContain("<h3");
    expect(markup).toContain('id="t"');
    const list = classesOf(markup, "h1");
    for (const c of ["text-section", "font-semibold", "text-down"]) expect(list).toContain(c);
    expect(list).not.toContain("text-foreground");
  });

  // `cn` reads text-section as a size, so a caller's size drops it, and the weight it carries goes with it.
  it("keeps the title's weight when a caller sets another size", () => {
    const list = classesOf(renderToStaticMarkup(h(CardTitle, { className: "text-base" }, "T")), "h3");
    expect(list).toContain("text-base");
    expect(list).not.toContain("text-section");
    expect(list).toContain("font-semibold");
  });
});

describe("the table", () => {
  const markup = renderToStaticMarkup(
    h(
      Table,
      null,
      h(TableCaption, null, "Caption"),
      h(TableHeader, null, h(TableRow, null, h(TableHead, null, "Name"))),
      h(TableBody, null, h(TableRow, null, h(TableCell, null, "a"))),
      h(TableFooter, null, h(TableRow, null, h(TableCell, null, "z")))
    )
  );
  const row = (tag: "thead" | "tbody" | "tfoot") => {
    const start = markup.indexOf(`<${tag}`);
    expect(start, tag).toBeGreaterThan(-1);
    return classesOf(markup.slice(start), "tr");
  };

  it("sets its text at the table size", () => {
    const list = classesOf(markup, "table");
    expect(list).toContain("text-table");
    expect(list).not.toContain("text-sm");
    expect(list).toContain("w-full");
    expect(list).toContain("caption-bottom");
    expect(classesOf(markup, "div")).toContain("overflow-auto");
  });

  it("puts the header on surface-2, with the strong border under it and no hover fill", () => {
    const list = classesOf(markup, "thead");
    for (const token of ["bg-surface-2", "[&_tr]:border-b", "[&_tr]:border-border", "[&_tr]:hover:bg-transparent"]) {
      expect(list, token).toContain(token);
    }
  });

  it("sets a head cell at the label size in muted-2, 36 px tall", () => {
    const list = classesOf(markup, "th");
    for (const token of ["h-9", "px-3", "text-label", "text-muted-2", "text-left", "align-middle"]) expect(list, token).toContain(token);
    expect(list).not.toContain("text-muted-foreground");
    expect(list).not.toContain("h-10");
  });

  it("divides rows with the soft border, fills a hovered row, and fills a selected row with accent-soft", () => {
    const list = row("tbody");
    for (const token of ["border-b", "border-border-soft", "transition-colors", "hover:bg-hover", "data-[state=selected]:bg-accent-soft"]) {
      expect(list, token).toContain(token);
    }
    expect(list).not.toContain("data-[state=selected]:bg-surface-2");
  });

  it("fills the row the page marks as the target (data-target) with accent-soft, without a motion of its own, in both themes", () => {
    const list = row("tbody");
    expect(list).toContain("data-[target]:bg-accent-soft");
    // The address alone no longer decides: a pick is a pushState entry, which the browser never makes the :target.
    expect(list).not.toContain("target:bg-accent-soft");
    // It is a ground that is there or not, not an animation, so it carries no motion-safe: variant, and a hovered row keeps its own.
    expect(list.filter((c) => c.includes("target")).every((c) => !c.includes("motion-safe"))).toBe(true);
    // The pages that the search sends a pick to give the row its id and its mark from the shared helper, and leave the ground to the table.
    for (const [file, id] of [
      ["components/admin/users-table.tsx", "user-"],
      ["components/admin/customer-site-limits.tsx", "customer-"],
    ] as const) {
      const text = fs.readFileSync(path.join(__dirname, "../src", file), "utf-8");
      expect(text, file).toMatch(new RegExp("<TableRow[^>]*\\{\\.\\.\\.targetRow\\(target, `" + id));
      expect(text, file).toContain("useTargetId()");
      expect(text, file).not.toMatch(/<TableRow[^>]*className=/);
    }
  });

  it("pads a cell 12 px across and 10 px down", () => {
    const list = classesOf(markup, "td");
    for (const token of ["px-3", "py-2.5", "align-middle"]) expect(list, token).toContain(token);
    expect(list).not.toContain("p-2");
  });

  it("keeps the checkbox helpers on a head and a cell", () => {
    for (const tag of ["th", "td"]) {
      const list = classesOf(markup, tag);
      expect(list, tag).toContain("[&:has([role=checkbox])]:pr-0");
      expect(list, tag).toContain("[&>[role=checkbox]]:translate-y-[2px]");
    }
  });

  it("lets the last row of the body go without a divider", () => {
    expect(classesOf(markup, "tbody")).toContain("[&_tr:last-child]:border-0");
  });

  it("puts the footer on surface-2 at full strength, with its top border", () => {
    const list = classesOf(markup, "tfoot");
    for (const token of ["border-t", "bg-surface-2", "font-medium"]) expect(list, token).toContain(token);
    expect(list.some((c) => c.includes("/50"))).toBe(false);
  });

  it("sets the caption at the caption size in the muted colour", () => {
    const list = classesOf(markup, "caption");
    expect(list).toContain("text-caption");
    expect(list).toContain("text-muted");
    expect(list).not.toContain("text-sm");
    expect(list).not.toContain("text-muted-foreground");
  });

  it("keeps a head cell's weight when a caller sets another size, and its size when a caller sets the alignment", () => {
    const head = (className: string) =>
      classesOf(renderToStaticMarkup(h(Table, null, h(TableHeader, null, h(TableRow, null, h(TableHead, { className }, "x"))))), "th");
    const aligned = head("text-right");
    expect(aligned).toContain("text-right");
    expect(aligned).toContain("text-label");
    expect(aligned).toContain("font-medium");
    const resized = head("text-body");
    expect(resized).toContain("text-body");
    expect(resized).not.toContain("text-label");
    expect(resized).toContain("font-medium");
  });

  it("lets a caller's class win over a row's own border colour", () => {
    const list = classesOf(
      renderToStaticMarkup(h(Table, null, h(TableBody, null, h(TableRow, { className: "border-border" })))),
      "tr"
    );
    expect(list).toContain("border-border");
    expect(list).not.toContain("border-border-soft");
  });
});

describe("the tabs", () => {
  const markup = renderToStaticMarkup(
    h(
      Tabs,
      { defaultValue: "a" },
      h(TabsList, null, h(TabsTrigger, { value: "a" }, "A"), h(TabsTrigger, { value: "b" }, "B")),
      h(TabsContent, { value: "a" }, "panel")
    )
  );
  const src = source("tabs.tsx");

  it("has a list on the page ground in the muted colour", () => {
    const list = classesWith(markup, 'role="tablist"');
    for (const token of ["bg-background", "p-1", "text-muted", "rounded-lg"]) expect(list, token).toContain(token);
    expect(list).not.toContain("text-muted-foreground");
  });

  it("keeps to its row and scrolls inside itself on a phone: no centring that would cut the first trigger, and no width of its own", () => {
    const list = classesWith(markup, 'role="tablist"');
    for (const token of ["max-w-full", "overflow-x-auto", "justify-start"]) expect(list, token).toContain(token);
    expect(list).not.toContain("justify-center");
  });

  it("has a trigger that is a transparent-edged chip, which takes the surface and a border when active", () => {
    const list = classesWith(markup, 'role="tab"');
    for (const token of [
      "rounded-md",
      "border",
      "border-transparent",
      "px-3",
      "py-0.5",
      "text-body",
      "font-medium",
      "text-muted",
      "hover:text-foreground",
      "transition-colors",
      "data-[state=active]:bg-surface",
      "data-[state=active]:border-control-border",
      "data-[state=active]:text-foreground",
      "inline-flex",
      "whitespace-nowrap",
      "disabled:pointer-events-none",
      "disabled:opacity-50",
    ]) {
      expect(list, token).toContain(token);
    }
    expect(list).not.toContain("text-sm");
    expect(list).not.toContain("text-muted-foreground");
    expect(list).not.toContain("transition-all");
  });

  it("fits inside the 28 px of the 36 px list: 2 px of padding and a 1 px border on each side of a 20 px line make 26 px", () => {
    const list = classesWith(markup, 'role="tab"');
    expect(list).toContain("py-0.5");
    expect(list).not.toContain("py-1");
  });

  it("edges the active chip with the control border, the one edge that is told from the page ground at 3:1 in both themes", () => {
    const list = classesWith(markup, 'role="tab"');
    expect(list).toContain("data-[state=active]:border-control-border");
    expect(list).not.toContain("data-[state=active]:border-border");
  });

  it("gives the trigger and the panel the focus recipe for something people click", () => {
    const parts = { trigger: classesWith(markup, 'role="tab"'), content: classesWith(markup, 'role="tabpanel"') };
    for (const [name, list] of Object.entries(parts)) {
      for (const token of FOCUS_RING.split(" ")) expect(list, `${name}: ${token}`).toContain(token);
    }
    expect(src).toContain("${FOCUS_RING}");
  });

  it("keeps the panel 12 px under the list", () => {
    const list = classesWith(markup, 'role="tabpanel"');
    expect(list).toContain("mt-3");
    expect(list).not.toContain("mt-2");
  });

  it("carries no shadow, no outline-none, no ring and no ring offset", () => {
    expect(src).not.toMatch(SHADOW);
    expect(src).not.toContain("outline-none");
    expect(src).not.toContain("focus-visible:ring");
    expect(src).not.toContain("ring-offset");
  });

  it("keeps the two class strings that theme-tokens.test.ts pins, each followed by another class where it is pinned", () => {
    expect(src).toContain("bg-background p-1");
    expect(src).toContain("data-[state=active]:bg-surface ");
  });
});

describe("the separator", () => {
  it("is a hairline on the border colour, a horizontal one by default and a vertical one on request", () => {
    const horizontal = classesOf(renderToStaticMarkup(h(Separator, null)), "div");
    for (const token of ["bg-border", "shrink-0", "w-full"]) expect(horizontal, token).toContain(token);
    expect(horizontal).not.toContain("bg-border-soft");
    const vertical = classesOf(renderToStaticMarkup(h(Separator, { orientation: "vertical" })), "div");
    expect(vertical).toContain("bg-border");
    expect(vertical).toContain("h-full");
  });
});

describe("the progress bar", () => {
  const markup = renderToStaticMarkup(h(Progress, { value: 40 }));
  const classAttributes = [...markup.matchAll(/\sclass="([^"]*)"/g)].map((m) => unescape(m[1]!).split(/\s+/));

  it("is a thin track in the idle ground, with an indicator in the busy tone", () => {
    expect(classAttributes).toHaveLength(2);
    const [track, indicator] = classAttributes as [string[], string[]];
    for (const token of ["h-1.5", "rounded-full", "bg-idle-bg", "w-full", "overflow-hidden"]) expect(track, token).toContain(token);
    expect(indicator).toContain("bg-busy");
  });

  it("does not use the accent, which never shows a status", () => {
    for (const list of classAttributes) {
      expect(list.some((c) => /(?:^|:)bg-(?:primary|accent)(?:\/|$)/.test(c))).toBe(false);
    }
  });

  it("draws the indicator as much of the track as the value, from the left", () => {
    expect(markup).toContain("translateX(-60%)");
  });
});

describe("the surface files", () => {
  const FILES = ["card.tsx", "table.tsx", "tabs.tsx", "separator.tsx", "progress.tsx"];

  it.each(FILES)("%s sets no text at text-sm, text-xs or a pixel size, and names no shadcn colour", (file) => {
    const text = source(file);
    expect(text).not.toMatch(SIZE_UTILITY);
    expect(text).not.toContain("text-muted-foreground");
    expect(text).not.toContain("bg-card");
    expect(text).not.toContain("bg-primary");
  });

  it.each(FILES)("%s carries no shadow", (file) => {
    expect(source(file)).not.toMatch(SHADOW);
  });
});
