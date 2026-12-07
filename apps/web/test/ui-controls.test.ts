// The controls of the redesign (DESIGN.md, "Shape and space" and "Components"): a button with no shadow and one
// focus recipe, fields that sit on `surface` with a control edge, and a select whose menu is the menu recipe.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, buttonVariants } from "@/components/ui/button";
import { FIELD_FOCUS, FOCUS_RING } from "@/components/ui/focus";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { attrOf, classesOf } from "./markup-helpers";

const SHADOW = /(?<![\w-])(?:drop-|inset-)?shadow(?:-\[[^\]\s]+\]|-\w+)?(?![\w-])/;

const buttonSource = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/button.tsx"), "utf-8");

/** The class attribute of the first element in the markup. */
function classOf(markup: string): string {
  const match = /^<[a-z]+[^>]*?\sclass="([^"]*)"/.exec(markup);
  expect(match, markup).not.toBeNull();
  return match![1]!;
}

/** The classes of a rendered element, as a list, so `toContain` matches whole classes and not pieces of one. */
function classes(markup: string): string[] {
  return classOf(markup).split(/\s+/);
}

const VARIANTS = ["default", "destructive", "outline", "ghost", "link"] as const;

const button = (props: object) => renderToStaticMarkup(createElement(Button, props));

describe("the focus recipes", () => {
  it("gives the outline recipe for a button and the border-and-ring recipe for a field", () => {
    expect(FOCUS_RING).toBe("focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring");
    expect(FIELD_FOCUS).toBe("focus-visible:outline-hidden focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring");
  });

  it("keeps outline-none out of both: a forced-colours mode still shows a transparent outline, not none", () => {
    expect(FOCUS_RING).not.toContain("outline-none");
    expect(FIELD_FOCUS).not.toContain("outline-none");
  });
});

describe("a button carries no shadow and one focus recipe", () => {
  it.each(VARIANTS)("the %s variant", (variant) => {
    const cls = classOf(button({ variant }));
    expect(cls).not.toMatch(SHADOW);
    for (const token of FOCUS_RING.split(" ")) expect(classes(button({ variant })), token).toContain(token);
    expect(cls).not.toContain("outline-none");
    expect(cls).not.toMatch(/(?<![\w-])ring(?:-|\b)/);
  });
});

describe("the button variants name tokens", () => {
  it.each([
    ["default", ["bg-accent", "text-on-accent", "hover:bg-accent/90"]],
    ["destructive", ["bg-down", "text-on-down", "hover:bg-down/90"]],
    ["outline", ["border", "border-border-strong", "bg-surface", "text-foreground", "hover:bg-hover"]],
    ["ghost", ["text-text-2", "hover:bg-hover", "hover:text-foreground"]],
    ["link", ["text-accent", "underline-offset-4", "hover:underline"]],
  ] as const)("the %s variant", (variant, expected) => {
    const list = classes(button({ variant }));
    for (const token of expected) expect(list, token).toContain(token);
  });

  it("has no secondary variant: its ground sat within 1.1:1 of every surface it could be on, so it read as plain text", () => {
    expect(buttonSource).not.toMatch(/(?<![\w-])secondary\s*:/);
    expect(buttonSource).not.toContain("bg-surface-2");
  });

  it("does not use a shadcn name for a button's colour", () => {
    for (const variant of VARIANTS) {
      expect(classOf(button({ variant })), variant).not.toMatch(/(?<![\w-])(?:[\w:]+:)?(?:bg|text)-(?:primary|destructive|secondary)\b/);
    }
  });
});

describe("button heights", () => {
  it.each([
    ["default", ["h-8.5", "px-3.5"]],
    ["sm", ["h-7.5", "px-2.5"]],
    ["lg", ["h-10", "px-5"]],
    ["icon", ["size-8.5"]],
  ] as const)("the %s size", (size, expected) => {
    const list = classes(button({ size }));
    for (const token of expected) expect(list, token).toContain(token);
  });

  it("sets the text at the body size, and at the caption size for a small button, never both", () => {
    expect(classes(button({}))).toContain("text-body");
    expect(classes(button({}))).toContain("font-medium");
    const small = classes(button({ size: "sm" }));
    expect(small).toContain("text-caption");
    expect(small).not.toContain("text-body");
    // The weight is written beside the size in the base, so the small size does not take it away.
    expect(small).toContain("font-medium");
  });

  it("keeps the same text rule when a caller takes the classes from buttonVariants for a link", () => {
    const small = buttonVariants({ variant: "outline", size: "sm" }).split(/\s+/);
    expect(small).toContain("text-caption");
    expect(small).not.toContain("text-body");
    expect(small).toContain("h-7.5");
  });

  it("lets a caller's own height win over the size's", () => {
    const list = classes(button({ className: "h-12" }));
    expect(list).toContain("h-12");
    expect(list).not.toContain("h-8.5");
  });
});

describe("a field sits on surface with a control edge", () => {
  const fields = {
    input: () => renderToStaticMarkup(createElement(Input)),
    textarea: () => renderToStaticMarkup(createElement(Textarea)),
  };

  it.each(Object.keys(fields) as (keyof typeof fields)[])("the %s", (name) => {
    const markup = fields[name]();
    const list = classes(markup);
    for (const token of ["bg-surface", "border", "border-input", "placeholder:text-muted-2", "aria-invalid:border-down", "text-foreground"]) {
      expect(list, token).toContain(token);
    }
    for (const token of FIELD_FOCUS.split(" ")) expect(list, token).toContain(token);
    expect(list).not.toContain("bg-transparent");
    expect(classOf(markup)).not.toMatch(SHADOW);
    expect(classOf(markup)).not.toContain("outline-none");
  });

  it("keeps the input at 16 px on a phone so iOS does not zoom into it, and at the body size from md", () => {
    const list = classes(fields.input());
    expect(list).toContain("text-base");
    expect(list).toContain("md:text-body");
    expect(list).toContain("h-8.5");
  });

  it("keeps the textarea at 16 px on a phone and at the body size from md", () => {
    const list = classes(fields.textarea());
    expect(list).toContain("text-base");
    expect(list).toContain("md:text-body");
  });

  it("lets a caller's class win over the field's own", () => {
    const list = classes(renderToStaticMarkup(createElement(Input, { className: "h-10" })));
    expect(list).toContain("h-10");
    expect(list).not.toContain("h-8.5");
  });
});

describe("the label", () => {
  it("is set at the label size in the second text colour, and keeps its peer-disabled rules", () => {
    const list = classes(renderToStaticMarkup(createElement(Label, { htmlFor: "x" }, "Name")));
    expect(list).toContain("text-label");
    expect(list).toContain("text-text-2");
    expect(list).toContain("peer-disabled:cursor-not-allowed");
    expect(list).toContain("peer-disabled:opacity-70");
    expect(list).not.toContain("text-sm");
  });

  it("writes its weight beside its size, so a caller's size does not take the weight away", () => {
    expect(classes(renderToStaticMarkup(createElement(Label, { htmlFor: "x" }, "Name")))).toContain("font-medium");
  });
});

describe("the select", () => {
  // A Radix select renders its parts only inside a browser, so its classes are read from the source.
  const source = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/select.tsx"), "utf-8");

  /**
   * The source of one part, from its opening tag to the `{...props}` that closes its attributes, so a test reads one part at a
   * time. The marker is a whole name: `<SelectPrimitive.Item` is not found in `<SelectPrimitive.ItemText`.
   */
  function part(marker: string): string {
    const start = source.search(new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.])`));
    expect(start, marker).toBeGreaterThan(-1);
    const end = source.indexOf("{...props}", start);
    expect(end, `${marker} spreads its props`).toBeGreaterThan(start);
    return source.slice(start, end);
  }

  it("finds a part by its whole name: a marker that is only the start of another part's name finds nothing", () => {
    expect(() => part("<SelectPrimitive.Scroll")).toThrow();
    expect(() => part("<SelectPrimitive.Item>")).toThrow();
    expect(part("<SelectPrimitive.ScrollUpButton")).toContain("ScrollUpButton");
    expect(part("<SelectPrimitive.Item")).not.toContain("ItemIndicator");
  });

  it("has a trigger with the field look, the field's focus recipe and the control height", () => {
    const trigger = part("<SelectPrimitive.Trigger");
    // Radix marks a select with no value `data-placeholder`, so that is where the placeholder colour goes: the
    // `placeholder:` variant styles the pseudo-element of an input and does nothing on a button.
    for (const token of ["bg-surface", "border-input", "h-8.5", "text-body", "data-[placeholder]:text-muted-2", "aria-invalid:border-down"]) {
      expect(trigger, token).toContain(token);
    }
    // The recipe is the one from focus.ts, not a copy that can drift: the test above holds what it contains.
    expect(trigger).toContain("${FIELD_FOCUS}");
    expect(trigger).not.toContain("bg-transparent");
    expect(trigger).not.toMatch(SHADOW);
    expect(trigger).not.toContain("outline-none");
    expect(trigger).not.toContain("focus:ring");
    expect(trigger).not.toContain("focus:outline");
    expect(trigger).not.toContain("ring-offset");
  });

  it("draws its chevron in the muted-2 token, the colour NativeSelect's chevron has, with no opacity of its own", () => {
    // Two selects side by side showed two greys: `opacity-50` on the foreground against `muted-2`. One token for both.
    const icon = source.slice(source.indexOf("<SelectPrimitive.Icon"), source.indexOf("</SelectPrimitive.Icon>"));
    expect(icon).toContain("<ChevronDown");
    expect(icon).toContain("text-muted-2");
    expect(icon).not.toContain("opacity-50");
    const native = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/native-select.tsx"), "utf-8");
    expect(native.slice(native.indexOf("<ChevronDown"))).toContain("text-muted-2");
  });

  it("has content that is the menu recipe: a bordered surface with the one shadow a menu may carry", () => {
    const content = part("<SelectPrimitive.Content");
    for (const token of ["rounded-lg", "border", "bg-surface", "text-foreground", "shadow-md"]) expect(content, token).toContain(token);
    expect(content).not.toContain("rounded-md");
  });

  it("has items that are rounded-md, set at the body size, and take their focus look from focus:bg-hover", () => {
    const item = part("<SelectPrimitive.Item");
    for (const token of ["rounded-md", "text-body", "focus:bg-hover", "focus:text-foreground", "outline-none"]) expect(item, token).toContain(token);
    expect(item).not.toContain("rounded-sm");
  });

  it("has a label at the label size and a separator on the soft border", () => {
    expect(part("<SelectPrimitive.Label")).toContain("text-label font-medium text-muted-2");
    expect(part("<SelectPrimitive.Separator")).toContain("bg-border-soft");
  });

  it("names no shadcn popover colour and sets no text at text-sm or text-xs", () => {
    expect(source).not.toContain("bg-popover");
    expect(source).not.toContain("text-popover-foreground");
    expect(source).not.toMatch(/(?<![\w-])text-(?:sm|xs)(?![\w-])/);
  });

  it("carries a shadow in the content only", () => {
    const hits = source.match(new RegExp(SHADOW.source, "g")) ?? [];
    expect(hits).toEqual(["shadow-md"]);
  });
});

describe("the native select", () => {
  const markup = (props: object = {}) =>
    renderToStaticMarkup(createElement(NativeSelect, { id: "role", ...props }, createElement("option", { value: "a" }, "A"), createElement("option", { value: "b" }, "B")));
  const field = () => classesOf(markup(), "select");

  it("has the look of the input: the same edge, ground, text, height, focus recipe and states", () => {
    const input = classes(renderToStaticMarkup(createElement(Input)));
    const select = field();
    for (const token of [
      "h-8.5", "w-full", "rounded-md", "border", "border-input", "bg-surface", "text-foreground", "text-base", "md:text-body",
      "aria-invalid:border-down", "disabled:cursor-not-allowed", "disabled:opacity-50", ...FIELD_FOCUS.split(" "),
    ]) {
      expect(select, token).toContain(token);
      expect(input, `the input has ${token}`).toContain(token);
    }
    expect(select).not.toContain("bg-transparent");
    expect(select.join(" ")).not.toMatch(SHADOW);
    expect(select.join(" ")).not.toContain("outline-none");
  });

  it("draws its own arrow, so it takes the browser's away and leaves room for the arrow on the right", () => {
    const select = field();
    expect(select).toContain("appearance-none");
    expect(select).toContain("pl-3");
    expect(select).toContain("pr-8");
  });

  it("puts a 16 px chevron, muted, on the right of a relative wrapper, and it takes no click", () => {
    const html = markup();
    expect(classes(html)).toContain("relative");
    const chevron = classesOf(html, "svg");
    for (const token of ["pointer-events-none", "absolute", "right-2.5", "top-1/2", "-translate-y-1/2", "size-4", "text-muted-2"]) expect(chevron, token).toContain(token);
    expect(html).toContain("lucide-chevron-down");
    expect(attrOf(html, "svg", "aria-hidden")).toBe("true");
  });

  it("dims the arrow with the field when the field is disabled", () => {
    expect(field()).toContain("peer");
    expect(classesOf(markup(), "svg")).toContain("peer-disabled:opacity-50");
  });

  it("puts the caller's width on the wrapper and the caller's class on the select, which wins over the select's own", () => {
    const html = markup({ wrapperClassName: "w-48", className: "h-10" });
    expect(classes(html)).toContain("w-48");
    expect(classesOf(html, "select")).not.toContain("w-48");
    expect(classesOf(html, "select")).toContain("h-10");
    expect(classesOf(html, "select")).not.toContain("h-8.5");
  });

  it("is a native select with the caller's options and attributes, so a label, a form and a screen reader work as they do", () => {
    const html = markup({ name: "role", "aria-describedby": "role-help", disabled: true, defaultValue: "b" });
    expect(attrOf(html, "select", "id")).toBe("role");
    expect(attrOf(html, "select", "name")).toBe("role");
    expect(attrOf(html, "select", "aria-describedby")).toBe("role-help");
    expect(html).toMatch(/<select[^>]*\sdisabled/);
    expect(html).toContain('<option value="a">A</option>');
    expect(html).toMatch(/<option value="b" selected="">B<\/option>/);
  });

  it("names no colour of the palette and sets no text at text-sm", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/native-select.tsx"), "utf-8");
    expect(source).not.toMatch(/(?<![\w-])(?:[\w[\]&>:-]+:)*(?:bg|text|border)-(?:white|black|gray|slate|zinc|red|amber|blue|primary|destructive)\b/);
    expect(source).not.toMatch(/(?<![\w-])text-(?:sm|xs)(?![\w-])/);
    expect(source).not.toContain("dark:");
  });
});
