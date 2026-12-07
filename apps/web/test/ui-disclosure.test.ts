// The Disclosure part (DESIGN.md, "Disclosure"): a native <details> with a summary and a chevron, for the part of a text
// that only some people need. It has no script, so the browser's own keyboard and screen-reader behaviour is the behaviour.
import { describe, expect, it } from "vitest";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Disclosure } from "@/components/ui/disclosure";
import { FOCUS_RING } from "@/components/ui/focus";
import { attrOf, classesOf, openingTag } from "./markup-helpers";

const render = (node: ReactNode) => renderToStaticMarkup(node as never);
const h = (type: unknown, props: object | null, ...children: ReactNode[]) =>
  createElement(type as ComponentType<object>, props, ...children);

describe("Disclosure", () => {
  const closed = render(h(Disclosure, { summary: "What to keep" }, h("p", null, "Keep the key outside the server.")));

  it("is a native details element, closed unless it is told to open", () => {
    expect(closed).toMatch(/^<details[\s>]/);
    expect(openingTag(closed, "details")).not.toMatch(/\sopen(=|\s|>)/);
  });

  it("opens by default when defaultOpen is set", () => {
    const open = render(h(Disclosure, { summary: "What to keep", defaultOpen: true }, "Text"));
    expect(openingTag(open, "details")).toMatch(/\sopen(=|\s|>)/);
  });

  it("is the group the chevron turns with", () => {
    expect(classesOf(closed, "details")).toContain("group");
  });

  it("takes the caller's classes beside its own", () => {
    const own = render(h(Disclosure, { summary: "More", className: "mt-4" }, "Text"));
    const list = classesOf(own, "details");
    expect(list).toContain("group");
    expect(list).toContain("mt-4");
  });

  it("writes the summary text in a summary element", () => {
    expect(closed).toMatch(/<summary[^>]*>.*What to keep<\/summary>/);
  });

  it("styles the summary as a text control: inline, medium weight, a pointer, no browser marker", () => {
    const list = classesOf(closed, "summary");
    for (const token of [
      "inline-flex",
      "items-center",
      "gap-1.5",
      "text-body",
      "font-medium",
      "text-foreground",
      "cursor-pointer",
      "list-none",
      "[&::-webkit-details-marker]:hidden",
      "rounded-sm",
    ]) {
      expect(list, token).toContain(token);
    }
  });

  it("keeps the focus ring and never turns the outline off", () => {
    const list = classesOf(closed, "summary");
    for (const token of FOCUS_RING.split(" ")) expect(list, token).toContain(token);
    expect(list).not.toContain("outline-none");
  });

  it("puts a 16 px chevron before the label that turns a quarter when the details are open", () => {
    expect(closed).toMatch(/<summary[^>]*><svg[^>]*>.*<\/svg>What to keep<\/summary>/);
    const list = classesOf(closed, "svg");
    for (const token of ["size-4", "shrink-0", "group-open:rotate-90", "transition-transform", "motion-reduce:transition-none"]) {
      expect(list, token).toContain(token);
    }
    expect(attrOf(closed, "svg", "aria-hidden")).toBe("true");
  });

  it("puts the content under the summary, three units away", () => {
    expect(closed).toMatch(/<\/summary><div class="[^"]*\bmt-3\b[^"]*"><p>Keep the key outside the server\.<\/p><\/div><\/details>/);
  });

  it("takes a node as the summary", () => {
    const node = render(h(Disclosure, { summary: h("span", { "data-x": "1" }, "Options") }, "Text"));
    expect(node).toMatch(/<summary[^>]*><svg[^>]*>.*<\/svg><span data-x="1">Options<\/span><\/summary>/);
  });
});
