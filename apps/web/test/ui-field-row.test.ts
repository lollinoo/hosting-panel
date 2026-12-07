// FieldRow (DESIGN.md, "Rows and alignment"): labelled fields and a button on one line. On `sm` and up the fields share three
// grid rows (label, control, help) through subgrid, so the controls and the button line up whatever a field carries; below
// `sm` everything stacks. The browser does the layout; what is pinned here is the markup and the classes that ask for it.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FieldRow, FieldRowActions, FieldRowField } from "@/components/ui/field-row";
import { Input } from "@/components/ui/input";
import { attrOf, classesOf, openingTag } from "./markup-helpers";

const render = (node: ReactNode) => renderToStaticMarkup(node as never);
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

const source = fs.readFileSync(path.resolve(__dirname, "../src/components/ui/field-row.tsx"), "utf-8");

const control = (id: string, extra: object = {}) => h(Input, { id, ...extra });

/** One field, alone, with the pieces a test asks for. */
const field = (props: object = {}) =>
  render(h(FieldRowField, { label: "Address", htmlFor: "address", ...props }, control("address")));

describe("FieldRowField", () => {
  it("ties the label to the control: the label's `for` is the id the caller gives the control", () => {
    const markup = field();
    expect(attrOf(markup, "label", "for")).toBe("address");
    expect(attrOf(markup, "input", "id")).toBe("address");
    expect(markup).toMatch(/<label[^>]*>Address<\/label>/);
  });

  it("puts the label first, then the control, then the help", () => {
    const markup = field({ help: "A host or a network" });
    expect(markup.indexOf("<label")).toBeLessThan(markup.indexOf("<input"));
    expect(markup.indexOf("<input")).toBeLessThan(markup.indexOf("A host or a network"));
  });

  it("writes the help as a muted caption whose id is the control's id and -help", () => {
    const markup = field({ help: "A host or a network" });
    expect(attrOf(markup, "p", "id")).toBe("address-help");
    const list = classesOf(markup, "p");
    for (const token of ["text-caption", "text-muted"]) expect(list, token).toContain(token);
    expect(list).not.toContain("text-down");
  });

  it("writes the error as a caption in the down colour whose id is the control's id and -error", () => {
    const markup = field({ error: "Not an address" });
    expect(attrOf(markup, "p", "id")).toBe("address-error");
    const list = classesOf(markup, "p");
    for (const token of ["text-caption", "text-down"]) expect(list, token).toContain(token);
    expect(markup).toContain("Not an address");
  });

  it("lets the error replace the help, never show both", () => {
    const markup = field({ help: "A host or a network", error: "Not an address" });
    expect(markup).toContain("Not an address");
    expect(markup).not.toContain("A host or a network");
    expect(markup.match(/<p[\s>]/g)).toHaveLength(1);
    expect(attrOf(markup, "p", "id")).toBe("address-error");
  });

  it("takes the ids from the caller when it has ones already, so a field that moves here keeps its ids", () => {
    expect(attrOf(field({ help: "Help", helpId: "address-hint" }), "p", "id")).toBe("address-hint");
    expect(attrOf(field({ error: "Bad", errorId: "address-problem" }), "p", "id")).toBe("address-problem");
  });

  it("renders no paragraph at all with neither help nor error, so the third grid row stays empty", () => {
    expect(field()).not.toContain("<p");
    expect(field({ help: "", error: null })).not.toContain("<p");
  });

  it("is three grid rows of the row's grid on sm and up, and a column of blocks below", () => {
    const list = classesOf(field(), "div");
    for (const token of ["flex", "flex-col", "min-w-0", "sm:grid", "sm:grid-rows-subgrid", "sm:row-span-3"]) expect(list, token).toContain(token);
  });

  it("spaces the label, the control and the help with margins, so an empty third row adds no space", () => {
    const markup = field({ help: "Help" });
    expect(classesOf(markup, "div").join(" ")).not.toMatch(/(?<![\w-])(?:[\w-]+:)*gap-/);
    expect(classesOf(markup, "label")).toContain("mb-1.5");
    expect(classesOf(markup, "p")).toContain("mt-1.5");
  });
});

describe("FieldRowActions", () => {
  const markup = render(h(FieldRowActions, null, h("button", null, "Block")));

  it("sits in the control row, so a 34 px button lines up with the controls, in the last column", () => {
    const list = classesOf(markup, "div");
    for (const token of ["sm:row-start-2", "sm:col-start-[-2]"]) expect(list, token).toContain(token);
  });

  it("centres what it holds in that row and holds it as the caller wrote it", () => {
    const list = classesOf(markup, "div");
    for (const token of ["flex", "items-center"]) expect(list, token).toContain(token);
    expect(markup).toContain("<button>Block</button>");
  });
});

describe("FieldRow", () => {
  const two = (props: object = {}, withActions = true) =>
    render(
      h(
        FieldRow,
        props,
        h(FieldRowField, { label: "Address", htmlFor: "address" }, control("address")),
        h(FieldRowField, { label: "Note", htmlFor: "note", help: "Shown to the team" }, control("note")),
        withActions ? h(FieldRowActions, null, h("button", null, "Block")) : null,
      ),
    );
  const template = (markup: string) => /--field-row-columns:([^;"]*)/.exec(openingTag(markup, "div"))?.[1];

  it("is a grid with three rows of its own on sm and up, and 12 px between columns", () => {
    const list = classesOf(two(), "div");
    for (const token of ["grid", "sm:grid-rows-[auto_auto_auto]", "gap-x-3"]) expect(list, token).toContain(token);
  });

  it("stacks below sm: one column, 12 px between the blocks, and the template starts at sm", () => {
    const list = classesOf(two(), "div");
    expect(list).toContain("grid-cols-1");
    expect(list).toContain("gap-y-3");
    expect(list).toContain("sm:grid-cols-(--field-row-columns)");
    // The row gap of the stack ends where the shared rows begin: the spacing there belongs to the margins of the field.
    expect(list).toContain("sm:gap-y-0");
    // No column template without the prefix, or the phone would get columns.
    expect(list.filter((token) => /^grid-cols-/.test(token))).toEqual(["grid-cols-1"]);
  });

  it("gives every field one 1fr and the actions an auto column", () => {
    expect(template(two())).toBe("1fr 1fr auto");
  });

  it("gives the fields only when there is no button", () => {
    expect(template(two({}, false))).toBe("1fr 1fr");
  });

  it("takes the template from the caller, such as a wide field and a narrow one", () => {
    expect(template(two({ columns: "2fr 1fr auto" }))).toBe("2fr 1fr auto");
  });

  it("merges a caller's class last", () => {
    const list = classesOf(two({ className: "mt-6" }), "div");
    expect(list).toContain("mt-6");
    expect(list).toContain("grid");
  });

  it("does not use a role: the row groups nothing a screen reader should announce", () => {
    expect(openingTag(two(), "div")).not.toContain("role=");
  });
});

describe("the source", () => {
  it("names no raw colour and no dark: variant", () => {
    expect(source).not.toMatch(/(?<![\w-])(?:[\w[\]&>:-]+:)*(?:bg|text|border)-(?:white|black|gray|slate|zinc|red|amber|blue|primary|destructive)\b/);
    expect(source).not.toContain("dark:");
  });

  it("does not use text-sm or text-xs, the sizes of the old scale", () => {
    expect(source).not.toMatch(/(?<![\w-])text-(?:sm|xs)(?![\w-])/);
  });
});
